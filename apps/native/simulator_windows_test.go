//go:build simulator

package main

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestSimulatorFaults(t *testing.T) {
	for _, fault := range []string{"offline", "paper_jam", "paper_out"} {
		t.Run(fault, func(t *testing.T) {
			t.Setenv("X_PRINTER_SIMULATOR_BEHAVIOR", fault)
			system, err := newSimulator(t.TempDir(), "office")
			if err != nil {
				t.Fatal(err)
			}
			devices, err := system.discover(t.Context())
			if err != nil || len(devices) != 1 || devices[0].Fault != fault {
				t.Fatalf("expected %s, got %v, %v", fault, devices, err)
			}
			plan, err := printPlan(devices[0], settings{"A4", "landscape", false, false, 1})
			if err != nil {
				t.Fatal(err)
			}
			for range 2 {
				err := system.print(t.Context(), "0123456789ABCDEF", samplePDF(), plan, nil)
				if !errors.Is(err, printerFault(fault)) {
					t.Fatalf("expected print to report %s, got %v", fault, err)
				}
			}
		})
	}
}

func TestSimulatorJamOnce(t *testing.T) {
	t.Setenv("X_PRINTER_SIMULATOR_BEHAVIOR", "jam-once")
	output := t.TempDir()
	system, err := newSimulator(output, "office")
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	devices, err := system.discover(ctx)
	if err != nil || len(devices) != 1 || devices[0].Fault != "" {
		t.Fatalf("expected a ready printer, got %v, %v", devices, err)
	}
	plan, err := printPlan(devices[0], settings{"A4", "landscape", false, false, 1})
	if err != nil {
		t.Fatal(err)
	}
	const id = "0123456789ABCDEF"
	pdf := samplePDF()
	path := filepath.Join(output, id+".pdf")
	if err := system.print(ctx, id, pdf, plan, nil); !errors.Is(err, printerFault("paper_jam")) {
		t.Fatalf("expected a paper jam, got %v", err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unexpected output after jam: %v", err)
	}
	if err := system.print(ctx, id, pdf, plan, nil); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(path); err != nil || !bytes.Equal(got, pdf) {
		t.Fatalf("invalid retry output: %v", err)
	}
}

func TestSimulator(t *testing.T) {
	ctx := t.Context()
	directory := t.TempDir()
	for _, profile := range []struct {
		name          string
		color, duplex bool
	}{
		{"office", true, true},
		{"mono-duplex", false, true},
		{"color-simplex", true, false},
	} {
		t.Run(profile.name, func(t *testing.T) {
			output := filepath.Join(directory, profile.name)
			system, err := newSimulator(output, profile.name)
			if err != nil {
				t.Fatal(err)
			}
			devices, err := system.discover(ctx)
			if err != nil || len(devices) != 1 || devices[0] != (printer{Name: simulatorName, Color: profile.color, Duplex: profile.duplex}) {
				t.Fatalf("unexpected simulated printer %v, %v", devices, err)
			}
			plan, err := printPlan(devices[0], settings{"A3", "landscape", profile.color, profile.duplex, 3})
			if err != nil {
				t.Fatal(err)
			}
			pdf := samplePDF()
			sim := system.(*simulator)
			failure := errors.New("simulated failure")
			sim.provider.FailNext(failure)
			if err := sim.print(ctx, "0123456789ABCDEF", pdf, plan, nil); !errors.Is(err, failure) {
				t.Fatalf("unexpected failure: %v", err)
			}
			for _, id := range []string{"0123456789ABCDEF", "FEDCBA9876543210"} {
				if err := sim.print(ctx, id, pdf, plan, nil); err != nil {
					t.Fatal(err)
				}
				if err := sim.print(ctx, id, []byte("%PDF-duplicate"), plan, nil); !errors.Is(err, os.ErrExist) {
					t.Fatalf("duplicate output: %v", err)
				}
				got, err := os.ReadFile(filepath.Join(output, id+".pdf"))
				if err != nil || !bytes.Equal(pdf, got) || len(sim.provider.Jobs()) != 0 {
					t.Fatalf("invalid output or retained PDF: %v", err)
				}
			}
			if sim.print(ctx, "../BAD_JOB_ID_01", pdf, plan, nil) == nil {
				t.Fatal("unsafe file name accepted")
			}
			plan.Printer = "Physical"
			if sim.print(ctx, "0123456789ABCDE0", pdf, plan, nil) == nil {
				t.Fatal("physical destination accepted")
			}
		})
	}
}
