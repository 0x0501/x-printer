package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"os"
	"path/filepath"
	"time"

	"golang.org/x/sys/windows/svc"
)

type serviceSnapshot struct {
	State                       connectionState
	Count                       int
	Faults                      map[string]string
	Hint, Activity, Job, Detail string
	status
}

func (local *store) publish(info status) error {
	snapshot := serviceSnapshot{
		State: info.Connection.state, Count: info.Connection.printers, Hint: info.Connection.hint, Faults: info.Connection.faults,
		Activity: info.Activity.key, Job: info.Activity.job, Detail: info.Activity.detail,
		status: info,
	}
	data, err := json.Marshal(snapshot)
	if err != nil {
		return err
	}
	_, err = local.db.Exec(`INSERT INTO background(singleton,snapshot,updated) VALUES(1,?,?)
		ON CONFLICT(singleton) DO UPDATE SET snapshot=excluded.snapshot, updated=excluded.updated`, data, time.Now().Unix())
	return err
}

func (local *store) serviceStatus() (status, error) {
	var data []byte
	var updated sql.NullInt64
	err := local.db.QueryRow("SELECT snapshot,updated FROM background WHERE singleton=1").Scan(&data, &updated)
	if err != nil {
		return status{}, err
	}
	if !updated.Valid || time.Since(time.Unix(updated.Int64, 0)) > 12*time.Second {
		return status{}, errors.New("Windows service is not responding")
	}
	var snapshot serviceSnapshot
	if err := json.Unmarshal(data, &snapshot); err != nil {
		return status{}, err
	}
	snapshot.Connection = connection{state: snapshot.State, printers: snapshot.Count, hint: snapshot.Hint, faults: snapshot.Faults}
	snapshot.status.Activity = notice{key: snapshot.Activity, job: snapshot.Job, detail: snapshot.Detail}
	return snapshot.status, nil
}

func (station *station) followService(ctx context.Context) {
	timer := time.NewTicker(time.Second)
	defer timer.Stop()
	started := time.Now()
	for {
		info, err := station.local.serviceStatus()
		station.update(func(state *status) {
			if err != nil {
				if time.Since(started) > 4*time.Second {
					state.Warning = "Waiting for the Windows service"
				}
				state.Connection = connection{state: connecting}
				return
			}
			*state = info
		})
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
	}
}

type printService struct {
	path    string
	backend func(*store) (printBackend, error)
}

func (service printService) run(ctx context.Context, ready func()) error {
	timer := time.NewTicker(time.Second)
	defer timer.Stop()
	for {
		_, err := os.Stat(service.path)
		if err == nil {
			break
		}
		if !errors.Is(err, os.ErrNotExist) {
			return err
		}
		// On first install the controller migrates the database only after
		// SCM reports Running. An upgrade already has a database.
		if ready != nil {
			ready()
			ready = nil
		}
		select {
		case <-timer.C:
		case <-ctx.Done():
			return nil
		}
	}
	local, err := openStationStore(service.path, true, false)
	if err != nil {
		return err
	}
	defer local.close()
	defer local.db.Exec("UPDATE background SET updated=NULL, snapshot=NULL")
	backend, err := service.backend(local)
	if err != nil {
		return err
	}
	worker := &station{local: local, system: backend, changed: make(chan struct{}, 1)}
	worker.history("", "")
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	worker.scan(ctx)
	go worker.monitorAfterScan(ctx)
	power := make(chan bool, 1)
	go managePower(ctx, false, power)
	defer worker.shutdown()
	var previous []byte
	var published time.Time
	for {
		var encrypted []byte
		err := local.db.QueryRow(`SELECT (SELECT encrypted FROM profile WHERE singleton=1
			AND coalesce((SELECT enabled FROM background WHERE singleton=1), 1))`).Scan(&encrypted)
		if err != nil {
			return err
		}
		if !bytes.Equal(encrypted, previous) {
			var profile config
			if encrypted != nil {
				if err := local.decodeProfile(encrypted, &profile); err != nil {
					return err
				}
			}
			profile.bindServer(releaseOrigin)
			worker.restart(profile)
			select {
			case power <- profile.Enabled && profile.validate() == nil:
			case <-ctx.Done():
				return nil
			}
			previous = encrypted
		}
		if time.Since(published) > 4*time.Second {
			if err := local.publish(worker.snapshot()); err != nil {
				return err
			}
			if ready != nil {
				ready()
				ready = nil
			}
			published = time.Now()
		}
		select {
		case <-ctx.Done():
			return nil
		case <-worker.changed:
			published = time.Time{}
		case <-timer.C:
		}
	}
}

func (service printService) Execute(_ []string, requests <-chan svc.ChangeRequest, changes chan<- svc.Status) (bool, uint32) {
	changes <- svc.Status{State: svc.StartPending, WaitHint: 15000}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- service.run(ctx, func() {
			changes <- svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
		})
	}()
	for {
		select {
		case err := <-done:
			if err != nil {
				log.Printf("Print service: %v", err)
				return true, 1
			}
			return false, 0
		case request := <-requests:
			switch request.Cmd {
			case svc.Interrogate:
				changes <- request.CurrentStatus
			case svc.Stop, svc.Shutdown:
				changes <- svc.Status{State: svc.StopPending, WaitHint: 30000}
				cancel()
			}
		}
	}
}

func (setup serviceSetup) printWorker() printService {
	return printService{path: setup.database, backend: func(local *store) (printBackend, error) {
		if setup.simulated {
			var preset string
			if err := local.db.QueryRow("SELECT preset FROM simulator WHERE singleton=1").Scan(&preset); err != nil && !errors.Is(err, sql.ErrNoRows) {
				return nil, err
			}
			return createSimulator(filepath.Join(filepath.Dir(setup.database), "output"), preset)
		}
		return printSystem{}, nil
	}}
}

func (setup serviceSetup) serve() error {
	logs := filepath.Join(filepath.Dir(setup.database), "logs")
	if err := os.MkdirAll(logs, 0700); err != nil {
		return err
	}
	log.SetOutput(&dailyLog{directory: logs})
	return svc.Run(setup.name, setup.printWorker())
}
