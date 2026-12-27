package main

import (
	"strings"
	"testing"
	"time"
)

func TestSpoolRecovery(t *testing.T) {
	start := time.Date(2026, 12, 26, 10, 17, 29, 0, time.UTC)
	for _, test := range []struct {
		name     string
		status   uint32
		after    time.Duration
		expected spoolResult
	}{
		{"still printing", jobPrinting, 10 * time.Second, spoolWaiting},
		{"recovered", jobPrinted | jobRetained, 12 * time.Second, spoolFinished},
		{"deadline PRINTED", jobPrinted, time.Minute, spoolUncertain},
		{"late PRINTED", jobPrinted, time.Minute + time.Second, spoolUncertain},
		{"only sent to printer", jobComplete, 12 * time.Second, spoolWaiting},
		{"sent without confirmation", jobComplete | jobRetained, time.Minute, spoolUncertain},
		{"contradictory status", jobPrinting | jobPrinted, time.Minute, spoolUncertain},
		{"error with complete bit", jobError | jobComplete, 12 * time.Second, spoolWaiting},
		{"removed", jobDeleting | jobPrinting, time.Second, spoolUncertain},
		{"persistent", 0x2012, time.Minute, spoolUncertain},
		{"retained without confirmation", jobRetained, time.Minute, spoolUncertain},
	} {
		t.Run(test.name, func(t *testing.T) {
			var watch spoolWatch
			if watch.observe(start, 0x2012, true) != spoolWaiting {
				t.Fatal("initial error should start recovery")
			}
			if got := watch.observe(start.Add(test.after), test.status, false); got != test.expected {
				t.Fatalf("status %#x: got %d, want %d", test.status, got, test.expected)
			}
		})
	}
	var watch spoolWatch
	if watch.disappeared() != spoolFinished || watch.observe(start, jobComplete, false) != spoolFinished {
		t.Fatal("normal spooler completion should still be accepted")
	}
	watch.observe(start, 0x2012, true)
	if watch.disappeared() != spoolUncertain || watch.observe(start, jobPrinted, true) != spoolWaiting {
		t.Fatal("missing job or custom driver status does not confirm recovery")
	}
	job := spoolEntry{id: "4", status: 0x2012, printed: 2, pages: 11, description: "check tray"}
	detail := watch.diagnostic(start.Add(time.Minute), job, "0x100000")
	for _, part := range []string{"job 4", "0x2012", "ERROR|PRINTING|RETAINED", "2/11", "printer=0x100000", "check tray", "10:17:29Z", "1m0s"} {
		if !strings.Contains(detail, part) {
			t.Errorf("missing %q in %q", part, detail)
		}
	}
}

func TestSpoolAmbiguousPrinted(t *testing.T) {
	for _, test := range []struct {
		name   string
		status uint32
		custom bool
	}{
		{"custom", jobPrinted, true},
		{"printing", jobPrinted | jobPrinting, false},
		{"custom COMPLETE", jobComplete, true},
		{"spooling COMPLETE", jobComplete | jobSpooling, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			var watch spoolWatch
			start := time.Unix(1, 0)
			if watch.observe(start, test.status, test.custom) != spoolWaiting || watch.disappeared() != spoolUncertain {
				t.Fatal("ambiguous completion must enter recovery")
			}
			if watch.observe(start.Add(time.Second), jobError, false) != spoolWaiting ||
				watch.firstStatus != test.status || watch.firstFault != start {
				t.Fatal("lost initial recovery status or timestamp")
			}
		})
	}
}

func TestSpoolActiveDriverMessage(t *testing.T) {
	var watch spoolWatch
	start := time.Unix(1, 0)
	if watch.observe(start, jobPrinting, true) != spoolWaiting {
		t.Fatal("driver message interrupted active printing")
	}
	if watch.observe(start.Add(2*time.Minute), jobComplete, false) != spoolFinished {
		t.Fatal("ordinary progress message prevented normal COMPLETE")
	}
}

func TestReviewedSpoolRelease(t *testing.T) {
	for _, status := range []uint32{jobComplete, jobDeleted, jobPrinted, jobPrinted | jobComplete} {
		for _, flags := range []uint32{status, status | jobRetained} {
			if !(spoolEntry{status: flags}).released() {
				t.Errorf("terminal job %#x held the queue", flags)
			}
		}
	}
	for _, job := range []spoolEntry{
		{status: jobComplete, description: "check tray"},
		{status: jobDeleted | jobPrinting}, {status: jobComplete | jobSpooling},
		{status: jobPrinted | jobError}, {status: jobDeleting}, {status: jobRetained},
	} {
		if job.released() {
			t.Errorf("uncertain job released the queue: %+v", job)
		}
	}
}
