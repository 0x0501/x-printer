package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

func schedule(action, target string) error {
	message, err := configureStartup(action, target)
	path := filepath.Join(filepath.Dir(filepath.Dir(target)), "setup.log")
	if err != nil || action != "start" {
		if err != nil {
			message = fmt.Sprintf("%s failed (0x%08X): %v", action, hresult(err), err)
		}
		if writeErr := os.WriteFile(path, []byte(message), 0600); writeErr != nil {
			return writeErr
		}
	}
	if err != nil {
		return fmt.Errorf("could not configure startup, see %s", path)
	}
	if action == "start" && message == "supervise" {
		service := exec.Command(target, "--supervise")
		service.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NO_WINDOW}
		if err := service.Start(); err != nil {
			return err
		}
		return service.Process.Release()
	}
	return nil
}

func install(program, target string, launch bool) error {
	if !strings.EqualFold(program, target) {
		if err := os.MkdirAll(filepath.Dir(target), 0700); err != nil {
			return err
		}
		source, err := os.Open(program)
		if err != nil {
			return err
		}
		defer source.Close()
		staged, err := os.CreateTemp(filepath.Dir(target), "install-*.tmp")
		if err != nil {
			return err
		}
		defer os.Remove(staged.Name())
		_, err = io.Copy(staged, source)
		if err == nil {
			err = staged.Sync()
		}
		if err = errors.Join(err, staged.Close()); err != nil {
			return err
		}
		if err := os.Rename(staged.Name(), target); err != nil {
			return fmt.Errorf("quit the tray app before upgrading: %w", err)
		}
	}
	if err := schedule("install", target); err != nil || !launch {
		return err
	}
	return schedule("start", target)
}

func uninstall(program, target string) error {
	if strings.EqualFold(program, target) {
		return errors.New("run --uninstall from the downloaded copy")
	}
	if _, err := os.Stat(target); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	path, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return err
	}
	handle, err := windows.CreateFile(path, windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING, 0, 0)
	if err != nil {
		return fmt.Errorf("quit the tray app before uninstalling: %w", err)
	}
	windows.CloseHandle(handle)
	if err := schedule("uninstall", target); err != nil {
		return err
	}
	return os.Remove(target)
}

func supervise(program, target string) error {
	if !strings.EqualFold(program, target) {
		return errors.New("start the installed copy")
	}
	lock, err := exclusive(target + ".lock")
	if errors.Is(err, windows.ERROR_LOCK_VIOLATION) {
		return nil
	}
	if err != nil {
		return err
	}
	defer lock.Close()
	failures := 0
	for {
		started := time.Now()
		child := exec.Command(program, "--background")
		child.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NO_WINDOW}
		if err := child.Run(); err == nil {
			return nil
		}
		reportAbnormalExit(filepath.Join(filepath.Dir(filepath.Dir(target)), stationDatabase))
		if time.Since(started) > 5*time.Minute {
			failures = 0
		}
		failures++
		if failures > 10 {
			return errors.New("too many consecutive startup failures")
		}
		time.Sleep(min(time.Second<<failures, time.Minute))
	}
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
