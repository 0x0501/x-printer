//go:build simulator

package main

import (
	"context"
	"encoding/hex"
	"errors"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"time"

	"github.com/timzifer/goprint"
	"github.com/timzifer/goprint/virtualprinter"
)

type simulator struct {
	provider *virtualprinter.Provider
	output   string
	behavior string
	fault    string
	release  string
}

func init() {
	createSimulator = newSimulator
}

func newSimulator(directory, profile string) (printBackend, error) {
	office := virtualprinter.Office(simulatorName)
	switch profile {
	case "", "office":
	case "mono-duplex":
		office.Caps.Color = false
	case "color-simplex":
		office.Caps.Duplex = false
	default:
		return nil, errors.New("expected X_PRINTER_SIMULATOR_PROFILE to be office, mono-duplex or color-simplex")
	}
	behavior := os.Getenv("X_PRINTER_SIMULATOR_BEHAVIOR")
	switch behavior {
	case "", "fault", "offline", "paper_jam", "jam-once", "paper_out", "hold":
	case "latency":
		value, err := strconv.Atoi(os.Getenv("X_PRINTER_SIMULATOR_LATENCY_MS"))
		if err != nil || value < 1 || value > 300000 {
			return nil, errors.New("X_PRINTER_SIMULATOR_LATENCY_MS must be between 1 and 300000")
		}
		office.Latency = time.Duration(value) * time.Millisecond
	default:
		return nil, errors.New("expected X_PRINTER_SIMULATOR_BEHAVIOR to be empty, fault, offline, paper_jam, jam-once, paper_out, hold or latency")
	}
	output, err := filepath.Abs(directory)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(output, 0700); err != nil {
		return nil, err
	}
	log.Printf("Simulator PDF output: %s", output)
	sim := &simulator{
		provider: virtualprinter.New("simulator", office),
		output:   output,
		behavior: behavior,
		release:  os.Getenv("X_PRINTER_SIMULATOR_RELEASE"),
	}
	switch behavior {
	case "fault":
		sim.provider.FailNext(errors.New("simulated printer fault"))
	case "jam-once":
		sim.provider.FailNext(printerFault("paper_jam"))
	case "offline", "paper_jam", "paper_out":
		sim.fault = behavior
	case "hold":
		if sim.release == "" {
			return nil, errors.New("X_PRINTER_SIMULATOR_RELEASE is required for hold behavior")
		}
		sim.provider.HoldJobs(true)
	}
	return sim, nil
}

func (*simulator) spoolJobs(string) []spoolEntry {
	return []spoolEntry{}
}

func (sim *simulator) discover(ctx context.Context) ([]printer, error) {
	queues, err := sim.provider.Printers(ctx)
	if err != nil {
		return nil, err
	}
	if len(queues) != 1 {
		return nil, errors.New("expected a single simulated printer")
	}
	queue := queues[0]
	return []printer{{Name: queue.Name, Color: queue.Caps.Color, Duplex: queue.Caps.Duplex, Fault: sim.fault}}, nil
}

func (sim *simulator) print(ctx context.Context, id string, pdf []byte, plan goprint.Settings, run *execution) error {
	if len(id) != 16 || plan.Printer != simulatorName {
		return errors.New("invalid simulated job or printer")
	}
	if _, err := hex.DecodeString(id); err != nil {
		return errors.New("invalid simulated job ID")
	}
	plan.Provider = sim.provider.Name()
	defer sim.provider.Reset()
	if sim.fault == "offline" {
		sim.provider.SetOffline(simulatorName, true)
	} else if sim.fault != "" {
		sim.provider.FailNext(printerFault(sim.fault))
	}
	job, err := sim.provider.Print(ctx, goprint.PDFBytes("X Printer "+id, pdf), plan)
	if sim.fault == "offline" && errors.Is(err, goprint.ErrBusy) {
		return printerFault("offline")
	}
	if err != nil {
		return err
	}
	if err := run.submitted(job.ID()); err != nil {
		return err
	}
	if sim.behavior == "hold" {
		go func() {
			for {
				if _, err := os.Stat(sim.release); err == nil {
					jobs := sim.provider.Jobs()
					if len(jobs) > 0 {
						_ = jobs[len(jobs)-1].SetState(goprint.JobCompleted)
						return
					}
				}
				time.Sleep(25 * time.Millisecond)
			}
		}()
	}
	if err := job.Wait(ctx); err != nil {
		return err
	}
	jobs := sim.provider.Jobs()
	if len(jobs) != 1 || jobs[0].Printer != plan.Printer {
		return errors.New("simulated print job mismatch")
	}
	path := filepath.Join(sim.output, id+".pdf")
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if errors.Is(err, os.ErrExist) && run != nil && run.reprint > 0 {
		path = filepath.Join(sim.output, id+"-"+strconv.Itoa(run.reprint)+".pdf")
		file, err = os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	}
	if err != nil {
		return err
	}
	_, err = file.Write(jobs[0].PDF)
	if err := errors.Join(err, file.Close()); err != nil {
		os.Remove(path)
		return err
	}
	log.Printf("Simulated print saved: %s", path)
	return nil
}
