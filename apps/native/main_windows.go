package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"time"

	"x-printer/assets"
	"x-printer/internal/origin"
)

const appName = assets.AppName
const simulatorName = appName + " Simulator"
const stationDatabase = "station.sqlite3"

var createSimulator func(string, string) (printBackend, error)
var releaseOrigin string
var relaunchProgram string

func fromEnvironment() config {
	address := releaseOrigin
	if address == "" {
		address = os.Getenv("X_PRINTER_URL")
	}
	if address == "" {
		address = os.Getenv("APP_URL")
	}
	if address == "" {
		address = "http://localhost:3000"
	}
	name := os.Getenv("X_PRINTER_DEVICE_ID")
	if name == "" {
		name = os.Getenv("COMPUTERNAME")
	}
	profile := config{URL: address, Device: name, Token: os.Getenv("X_PRINTER_DEVICE_TOKEN")}
	if target := os.Getenv("X_PRINTER_PRINTER"); target != "" {
		profile.Printers = []string{target}
	}
	return profile
}

func (profile *config) bindServer(address string) {
	if address == "" {
		return
	}
	saved, err := origin.Parse(profile.URL)
	if err != nil || saved.String() != address {
		profile.Token = ""
		profile.Enabled = false
	}
	profile.URL = address
}

func run(args []string) error {
	program, err := os.Executable()
	if err != nil {
		return err
	}
	setup, err := newServiceSetup(createSimulator != nil)
	if err != nil {
		return err
	}
	if len(args) == 1 && args[0] == "--service" {
		return setup.serve()
	}
	if len(args) == 2 && args[0] == "--after-update" {
		pid, err := strconv.Atoi(args[1])
		if err != nil || pid <= 0 {
			return errors.New("invalid update process")
		}
		backup := previousProgram(program, pid)
		if _, err := programVersion(backup); err == nil {
			_ = retryAfterStop(func() error { return os.Remove(backup) })
		}
		args = nil
	}
	if len(args) == 2 && (args[0] == "--upgrade-service" || args[0] == "--upgrade-installed") {
		return setup.upgrade(program, args[1], args[0] == "--upgrade-service")
	}
	if len(args) == 2 && slices.Contains([]string{"--install-service", "--remove-service", "--uninstall-service"}, args[0]) {
		return setup.administer(program, args[0], args[1])
	}
	root, err := os.UserCacheDir()
	if err != nil {
		return err
	}
	root = filepath.Join(root, "x-printer")
	command := ""
	if len(args) == 1 && slices.Contains([]string{"--install", "--register", "--uninstall"}, args[0]) {
		command, args = args[0], nil
	}
	headless := slices.Contains(args, "--headless")
	background := slices.Contains(args, "--background")
	once := slices.Contains(args, "--once")
	virtual := slices.Contains(args, "--virtual-printer")
	simulate := slices.Contains(args, "--simulate") || (!headless && !virtual && createSimulator != nil)
	for _, arg := range args {
		switch {
		case arg == "--headless" && !background, arg == "--background" && !headless, arg == "--once" && headless:
		case arg == "--virtual-printer" && createVirtual != nil && (headless || background):
		case arg == "--simulate" && createSimulator != nil && !virtual && !background:
		default:
			return errors.New("usage: x-printer.exe [--install | --register | --uninstall | --background | --headless [--once]]")
		}
	}
	path := os.Getenv("X_PRINTER_DB")
	if path == "" {
		path = filepath.Join(root, stationDatabase)
		if virtual {
			path = filepath.Join(root, "virtual.sqlite3")
		} else if simulate {
			path = filepath.Join(root, "simulator", "queue.sqlite3")
		}
	}
	logs := filepath.Join(filepath.Dir(path), "logs")
	if err := os.MkdirAll(logs, 0700); err != nil {
		return err
	}
	log.SetOutput(io.MultiWriter(&dailyLog{directory: logs}, os.Stderr))
	log.Printf("Starting background=%t headless=%t virtual=%t simulator=%t", background, headless, virtual, simulate)
	managed := !headless && !virtual && createVirtual == nil
	var local *store
	if managed {
		local, err = setup.openController(path)
	} else {
		local, err = openStore(path)
	}
	if err != nil {
		return err
	}
	worker := &station{local: local, system: printSystem{}, changed: make(chan struct{}, 1)}
	defer func() {
		if worker.local != nil {
			worker.local.close()
		}
	}()
	profile := fromEnvironment()
	presetChanged := false
	if simulate {
		preset := os.Getenv("X_PRINTER_SIMULATOR_PROFILE")
		worker.system, err = createSimulator(filepath.Join(filepath.Dir(path), "output"), preset)
		if err != nil {
			return err
		}
		if managed {
			presetChanged, err = local.simulatorPreset(preset)
			if err != nil {
				return err
			}
		}
		profile.Printers = []string{simulatorName}
		if os.Getenv("X_PRINTER_DEVICE_ID") == "" {
			profile.Device += "-simulator"
		}
		profile.Enabled = profile.Token != ""
	} else if virtual {
		system, release, err := createVirtual(os.Getenv("X_PRINTER_OUTPUT"))
		if err != nil {
			return err
		}
		defer release()
		worker.system = system
		profile.Printers = []string{system.testName}
		if os.Getenv("X_PRINTER_DEVICE_ID") == "" {
			profile.Device += "-virtual"
		}
	}
	if headless || virtual {
		if len(profile.Printers) == 0 {
			return errors.New("set X_PRINTER_PRINTER to the exact printer name")
		}
		profile.Enabled = true
	} else if err := local.load(&profile); err != nil {
		return err
	}
	profile.bindServer(releaseOrigin)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	app := &panel{station: worker, background: background, simulated: simulate, ctx: ctx}
	if managed {
		control := &backgroundControl{setup: setup, program: program, worker: worker, logPath: filepath.Join(filepath.Dir(path), "setup.log")}
		if !simulate && releaseOrigin != "" {
			control.legacy = filepath.Join(root, "bin", "x-printer.exe")
		}
		app.control = control
		defer func() {
			if app.updates != nil && app.updates.guard != nil {
				app.updates.guard.Close()
			}
		}()
		defer control.stop()
		enabled, err := local.backgroundEnabled()
		if err != nil {
			return err
		}
		if command != "" {
			if err := control.change(profile, command != "--uninstall", true); err != nil {
				return err
			}
			if command == "--install" {
				worker.local.close()
				worker.local = nil
				child := exec.Command(setup.target, "--background")
				if err := child.Start(); err != nil {
					return err
				}
				return child.Process.Release()
			}
			return nil
		}
		if background && !enabled {
			return nil
		}
		app.installOnOpen, app.refreshService = enabled, presetChanged
		if !enabled {
			if err := control.start(ctx, profile); err != nil {
				return err
			}
		}
	} else if command != "" {
		return errors.New("service registration is disabled in automated tests")
	} else {
		worker.history("", "")
		worker.scan(ctx)
		if once {
			return worker.session(ctx, profile, true)
		}
		go worker.monitorAfterScan(ctx)
		if headless {
			ctx, stop := signal.NotifyContext(ctx, os.Interrupt)
			defer stop()
			return worker.session(ctx, profile, false)
		}
		worker.restart(profile)
		defer worker.shutdown()
	}
	return app.run(profile)
}

type dailyLog struct {
	directory, day string
}

func (writer *dailyLog) Write(data []byte) (int, error) {
	now := time.Now()
	day := now.Format(time.DateOnly)
	if day != writer.day {
		writer.day = day
		files, _ := filepath.Glob(filepath.Join(writer.directory, "x-printer.????-??-??.log"))
		for _, file := range files {
			if filepath.Base(file) < "x-printer."+now.AddDate(0, 0, -6).Format(time.DateOnly)+".log" {
				os.Remove(file)
			}
		}
	}
	file, err := os.OpenFile(filepath.Join(writer.directory, fmt.Sprintf("x-printer.%s.log", day)), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		return 0, err
	}
	defer file.Close()
	return file.Write(data)
}
