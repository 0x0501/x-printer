//go:build simulator

package main

import (
	"context"
	"encoding/hex"
	"errors"
	"log"
	"os"
	"path/filepath"

	"github.com/timzifer/goprint"
	"github.com/timzifer/goprint/virtualprinter"
)

type simulator struct {
	provider *virtualprinter.Provider
	output   string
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
	output, err := filepath.Abs(directory)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(output, 0700); err != nil {
		return nil, err
	}
	log.Printf("Simulator PDF output: %s", output)
	return &simulator{
		provider: virtualprinter.New("simulator", office),
		output:   output,
	}, nil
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
	return []printer{{queue.Name, queue.Caps.Color, queue.Caps.Duplex}}, nil
}

func (sim *simulator) print(ctx context.Context, id string, pdf []byte, plan goprint.Settings) error {
	if len(id) != 16 || plan.Printer != simulatorName {
		return errors.New("invalid simulated job or printer")
	}
	if _, err := hex.DecodeString(id); err != nil {
		return errors.New("invalid simulated job ID")
	}
	plan.Provider = sim.provider.Name()
	defer sim.provider.Reset()
	job, err := sim.provider.Print(ctx, goprint.PDFBytes("X Printer "+id, pdf), plan)
	if err != nil {
		return err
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
