package main

import (
	"context"
	"errors"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

type backgroundControl struct {
	setup                    serviceSetup
	program, legacy, logPath string
	worker                   *station
	cancel                   context.CancelFunc
	done                     chan struct{}
	lock                     *os.File
	active                   bool
}

func (setup serviceSetup) openController(path string) (*store, error) {
	if err := verifyDataDirectory(filepath.Dir(setup.database)); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return openStore(path)
		}
		return nil, err
	}
	if _, err := os.Stat(setup.database); errors.Is(err, os.ErrNotExist) {
		return openStore(path)
	} else if err != nil {
		return nil, err
	}
	return openStationStore(setup.database, true, true)
}

func (control *backgroundControl) stop() {
	if control.cancel != nil {
		control.cancel()
		<-control.done
		control.cancel = nil
	}
	control.worker.shutdown()
	if control.lock != nil {
		control.lock.Close()
		control.lock = nil
	}
}

func (control *backgroundControl) start(ctx context.Context, profile config) error {
	worker := control.worker
	if control.active && !worker.local.machine {
		return errors.New("service cannot use a per-user database")
	}
	if !control.active && worker.local.machine {
		lock, err := exclusive(control.setup.database + ".lock")
		if err != nil {
			return err
		}
		control.lock = lock
	}
	ctx, control.cancel = context.WithCancel(ctx)
	control.done = make(chan struct{})
	if control.active {
		go func() {
			defer close(control.done)
			worker.followService(ctx)
		}()
	} else {
		worker.history("", "")
		worker.restart(profile)
		go func() {
			defer close(control.done)
			worker.monitor(ctx)
		}()
	}
	return nil
}

func (control *backgroundControl) setupFailed(enable bool, failure error) error {
	installed, running, err := control.setup.inspect()
	if err != nil {
		return errors.Join(failure, err)
	}
	control.active = running && control.worker.local.machine
	if enable && !installed && errors.Is(failure, windows.ERROR_CANCELLED) {
		return errors.Join(failure, control.worker.local.setBackground(false))
	}
	return failure
}

func (control *backgroundControl) change(profile config, enable, explicit bool) (result error) {
	control.stop()
	defer func() {
		message := "Background printing disabled."
		if control.active {
			message = "Automatic Windows service enabled."
		}
		if result != nil {
			message = result.Error()
			log.Printf("Background printing: %v", result)
		}
		if err := os.WriteFile(control.logPath, []byte(message), 0600); err != nil {
			log.Print(err)
		}
	}()
	setup := control.setup
	worker := control.worker
	if err := setup.configure(control.program, enable, explicit); err != nil {
		return control.setupFailed(enable, err)
	}
	control.active = enable && worker.local.machine
	var legacyErr error
	if control.legacy != "" {
		legacyErr = removeLegacyStartup(control.legacy)
		if legacyErr != nil && enable && !worker.local.machine {
			return legacyErr
		}
		if legacyErr == nil {
			control.legacy = ""
		}
	}
	if enable && !worker.local.machine {
		if err := verifyDataDirectory(filepath.Dir(setup.database)); err != nil {
			return err
		}
		shared, err := worker.local.migrate(setup.database, profile)
		if err != nil {
			return err
		}
		worker.local.close()
		worker.local = shared
	}
	control.active = enable
	if err := worker.local.setBackground(enable); err != nil {
		return err
	}
	return errors.Join(legacyErr, setup.trayStartup(enable))
}

func managePower(ctx context.Context, enabled bool, changes <-chan bool) {
	const continuous = 0x80000000
	kernel := windows.NewLazySystemDLL("kernel32.dll")
	getPower := kernel.NewProc("GetSystemPowerStatus")
	setState := kernel.NewProc("SetThreadExecutionState")
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	defer setState.Call(continuous)
	timer := time.NewTicker(5 * time.Second)
	defer timer.Stop()
	active := false
	for {
		var power struct {
			AC, Battery, Percent, Saver byte
			Remaining, Full             uint32
		}
		ok, _, _ := getPower.Call(uintptr(unsafe.Pointer(&power)))
		required := enabled && ok != 0 && power.AC == 1
		if active != required {
			flags := uintptr(continuous)
			if required {
				flags |= 1
			}
			if ok, _, _ := setState.Call(flags); ok == 0 {
				log.Print("Windows declined the power request")
			} else {
				active = required
			}
		}
		select {
		case <-ctx.Done():
			return
		case enabled = <-changes:
		case <-timer.C:
		}
	}
}
