//go:build simulator

package main

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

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
			if err != nil || len(devices) != 1 || devices[0] != (printer{simulatorName, profile.color, profile.duplex, ""}) {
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
