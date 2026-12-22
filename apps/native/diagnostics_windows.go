package main

import (
	"context"
	"errors"
	"log"
	"net"
	"time"
)

type incident struct {
	EventID    string `json:"eventId"`
	Code       string `json:"code"`
	Job        string `json:"job,omitempty"`
	Status     int    `json:"status,omitempty"`
	OccurredAt string `json:"occurredAt"`
}

type diagnosticNetwork struct {
	LocalIP net.IP `json:"localIp,omitempty"`
	MAC     string `json:"mac,omitempty"`
}

func activeNetworks() []diagnosticNetwork {
	var networks []diagnosticNetwork
	adapters, _ := net.Interfaces()
	for _, adapter := range adapters {
		if adapter.Flags&net.FlagUp == 0 || adapter.Flags&net.FlagLoopback != 0 {
			continue
		}
		mac := ""
		if hardware := adapter.HardwareAddr; len(hardware) == 6 && hardware[0]&1 == 0 {
			mac = hardware.String()
			if mac == "00:00:00:00:00:00" {
				mac = ""
			}
		}
		addresses, _ := adapter.Addrs()
		for _, address := range addresses {
			if network, ok := address.(*net.IPNet); ok && (network.IP.IsGlobalUnicast() || network.IP.IsLinkLocalUnicast()) {
				networks = append(networks, diagnosticNetwork{LocalIP: network.IP, MAC: mac})
			}
		}
	}
	return networks
}

func networkFor(preferred net.IP, networks []diagnosticNetwork) diagnosticNetwork {
	var fallback diagnosticNetwork
	for _, candidate := range networks {
		if candidate.LocalIP.Equal(preferred) {
			return candidate
		}
		if !candidate.LocalIP.IsGlobalUnicast() || candidate.MAC == "" {
			continue
		}
		if fallback.LocalIP == nil || fallback.LocalIP.To4() == nil && candidate.LocalIP.To4() != nil {
			fallback = candidate
		}
	}
	return fallback
}

func (server *api) startSession(local *store) error {
	server.local = local
	tx, err := local.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`INSERT INTO incidents
		SELECT origin,device,lower(hex(randomblob(16))),'crash','',0,?
		FROM sessions WHERE origin=? AND device=?`, timestamp(), server.base.String(), server.device); err != nil {
		return err
	}
	if _, err := tx.Exec(`INSERT OR REPLACE INTO sessions VALUES(?,?,?)`, server.base.String(), server.device, timestamp()); err != nil {
		return err
	}
	return tx.Commit()
}

func (server *api) endSession() {
	if failure := recover(); failure != nil {
		server.note("panic", "", nil)
		panic(failure)
	}
	if _, err := server.local.db.Exec("DELETE FROM sessions WHERE origin=? AND device=?", server.base.String(), server.device); err != nil {
		log.Print("Could not record clean shutdown")
	}
}

func (server *api) note(code, job string, err error) {
	if code == "storage" {
		server.storageFailed.Store(true)
	}
	if server.local == nil {
		return
	}
	if job == "" {
		server.mu.Lock()
		recent := time.Since(server.lastIncident[code]) < time.Minute
		if !recent {
			server.lastIncident[code] = time.Now()
		}
		server.mu.Unlock()
		if recent {
			return
		}
	}
	status := 0
	var failure *responseError
	if errors.As(err, &failure) && failure.status >= 400 && failure.status <= 599 {
		status = failure.status
	} else if errors.Is(err, errUnauthorized) {
		status = 401
	} else if errors.Is(err, errStale) {
		status = 409
	}
	if _, err := server.local.db.Exec(`INSERT INTO incidents VALUES(?,?,lower(hex(randomblob(16))),?,?,?,?)`,
		server.base.String(), server.device, code, job, status, timestamp()); err != nil {
		log.Print("Unable to persist device diagnostic")
		return
	}
	_, _ = server.local.db.Exec(`DELETE FROM incidents WHERE rowid IN (SELECT rowid FROM incidents ORDER BY rowid DESC LIMIT -1 OFFSET 256)`)
}

func (server *api) flushIncidents(ctx context.Context) error {
	rows, err := server.local.db.Query(`SELECT event_id,code,job,status,occurred_at FROM incidents
		WHERE origin=? AND device=? ORDER BY rowid LIMIT 20`, server.base.String(), server.device)
	if err != nil {
		return err
	}
	defer rows.Close()
	var events []incident
	for rows.Next() {
		var entry incident
		if err := rows.Scan(&entry.EventID, &entry.Code, &entry.Job, &entry.Status, &entry.OccurredAt); err != nil {
			return err
		}
		events = append(events, entry)
	}
	if err := rows.Err(); err != nil || len(events) == 0 {
		return err
	}
	server.mu.Lock()
	preferred := server.heartbeatIP
	server.mu.Unlock()
	batch := struct {
		DeviceID string     `json:"deviceId"`
		Events   []incident `json:"events"`
		diagnosticNetwork
	}{server.device, events, networkFor(preferred, activeNetworks())}
	if err := server.post(ctx, "diagnostics", batch, nil); err != nil {
		return err
	}
	tx, err := server.local.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, entry := range events {
		if _, err := tx.Exec("DELETE FROM incidents WHERE event_id=?", entry.EventID); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (server *api) diagnostics(ctx context.Context) {
	failures := 0
	for ctx.Err() == nil {
		wait := 15 * time.Second
		if err := server.flushIncidents(ctx); err != nil {
			failures++
			wait = backoff(failures, err)
		} else {
			failures = 0
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}
