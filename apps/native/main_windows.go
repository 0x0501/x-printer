package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"x-printer/internal/origin"

	"golang.org/x/sys/windows"
)

const simulatorName = "X Printer Simulator"
const stationDatabase = "station.sqlite3"

var createSimulator func(string, string) (printBackend, error)
var releaseOrigin string

func main() {
	if err := run(os.Args[1:]); err != nil {
		log.Print(err)
		if len(os.Args) == 1 {
			windows.MessageBox(0, windows.StringToUTF16Ptr(err.Error()), windows.StringToUTF16Ptr("X Printer"), windows.MB_ICONERROR)
		}
		os.Exit(1)
	}
}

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
	root, err := os.UserCacheDir()
	if err != nil {
		return err
	}
	root = filepath.Join(root, "x-printer")
	target := filepath.Join(root, "bin", "x-printer.exe")
	if len(args) == 0 && strings.EqualFold(program, target) {
		return schedule("start", target)
	}
	if len(args) == 1 {
		switch args[0] {
		case "--install", "--register":
			return install(program, target, args[0] == "--install")
		case "--uninstall":
			return uninstall(program, target)
		case "--supervise":
			return supervise(program, target)
		}
	}
	headless := slices.Contains(args, "--headless")
	background := slices.Contains(args, "--background")
	once := slices.Contains(args, "--once")
	virtual := slices.Contains(args, "--virtual-printer")
	simulate := slices.Contains(args, "--simulate") || (len(args) == 0 && createSimulator != nil)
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
	local, err := openStore(path)
	if err != nil {
		return err
	}
	defer func() {
		if local != nil {
			local.close()
		}
	}()
	worker := &station{local: local, system: printSystem{}, changed: make(chan struct{}, 1)}
	profile := fromEnvironment()
	if simulate {
		worker.system, err = createSimulator(filepath.Join(filepath.Dir(path), "output"), os.Getenv("X_PRINTER_SIMULATOR_PROFILE"))
		if err != nil {
			return err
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
	worker.history("", "")
	if once {
		worker.scan(ctx)
		return worker.session(ctx, profile, true)
	}
	if headless || virtual || simulate {
		worker.scan(ctx)
	}
	go worker.monitor(ctx)
	if headless {
		ctx, stop := signal.NotifyContext(ctx, os.Interrupt)
		defer stop()
		return worker.session(ctx, profile, false)
	}
	app := &panel{station: worker, background: background, simulated: simulate, ctx: ctx}
	if background && !virtual {
		app.power = make(chan bool, 1)
		go managePower(ctx, profile.Enabled, app.power)
	}
	worker.restart(profile)
	err = app.run(profile)
	worker.stop()
	<-worker.done
	if err == nil && app.install {
		local.close()
		local = nil
		return install(program, target, true)
	}
	return err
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
