package main

import (
	"fmt"
	"strings"
	"time"

	"golang.org/x/sys/windows"
)

// JOB_INFO_1.Status uses a different set of flags from PRINTER_INFO_2.Status.
const (
	jobPaused       = 0x1
	jobError        = 0x2
	jobDeleting     = 0x4
	jobSpooling     = 0x8
	jobPrinting     = 0x10
	jobOffline      = 0x20
	jobPaperOut     = 0x40
	jobPrinted      = 0x80
	jobDeleted      = 0x100
	jobBlocked      = 0x200
	jobIntervention = 0x400
	jobRestart      = 0x800
	jobComplete     = 0x1000
	jobRetained     = 0x2000
	jobRendering    = 0x4000
	jobFaults       = jobPaused | jobError | jobOffline | jobPaperOut | jobBlocked | jobIntervention
	recoveryWindow  = time.Minute
)

func jobFlags(status uint32) string {
	var flags []string
	for _, flag := range []struct {
		bit  uint32
		name string
	}{
		{jobPaused, "PAUSED"}, {jobError, "ERROR"}, {jobDeleting, "DELETING"},
		{jobSpooling, "SPOOLING"}, {jobPrinting, "PRINTING"}, {jobOffline, "OFFLINE"},
		{jobPaperOut, "PAPEROUT"}, {jobPrinted, "PRINTED"}, {jobDeleted, "DELETED"},
		{jobBlocked, "BLOCKED_DEVQ"}, {jobIntervention, "USER_INTERVENTION"},
		{jobRestart, "RESTART"}, {jobComplete, "COMPLETE"}, {jobRetained, "RETAINED"},
		{jobRendering, "RENDERING_LOCALLY"},
	} {
		if status&flag.bit != 0 {
			flags = append(flags, flag.name)
		}
	}
	return strings.Join(flags, "|")
}

type spoolWatch struct {
	firstFault  time.Time
	firstStatus uint32
}

// Copy the fields needed for diagnosis before Windows reuses its buffer.
type spoolEntry struct {
	id, title      string
	status         uint32
	description    string
	printed, pages uint32
	submitted      windows.Systemtime
}

type spoolResult int

const (
	spoolWaiting spoolResult = iota
	spoolFinished
	spoolUncertain
)

// COMPLETE alone means that the job was sent to the printer. After a fault
// or restart, only accept an unambiguous PRINTED status from the same job.
func confirmedPrinted(status uint32) bool {
	return status&jobPrinted != 0 && status & ^uint32(jobPrinted|jobComplete|jobRetained) == 0
}

func (job spoolEntry) released() bool {
	status := job.status &^ jobRetained
	return job.description == "" && (status == jobDeleted || status == jobComplete || confirmedPrinted(status))
}

func (watch *spoolWatch) observe(now time.Time, status uint32, custom bool) spoolResult {
	recovering := !watch.firstFault.IsZero()
	if recovering && now.Sub(watch.firstFault) >= recoveryWindow {
		return spoolUncertain
	}
	if status&(jobDeleting|jobDeleted) != 0 {
		return spoolUncertain
	}
	normalComplete := !recovering && status&^jobRetained == jobComplete
	if !custom && (normalComplete || confirmedPrinted(status)) {
		return spoolFinished
	}
	if !recovering && status&(jobFaults|jobPrinted|jobComplete) != 0 {
		watch.firstFault, watch.firstStatus = now, status
	}
	return spoolWaiting
}

func (watch spoolWatch) disappeared() spoolResult {
	if watch.firstFault.IsZero() {
		return spoolFinished
	}
	return spoolUncertain
}

func (watch spoolWatch) diagnostic(now time.Time, job spoolEntry, printer string) string {
	detail := fmt.Sprintf("Windows job %s status=%#x (%s) pages=%d/%d printer=%s", job.id, job.status, jobFlags(job.status), job.printed, job.pages, printer)
	if !watch.firstFault.IsZero() {
		detail += fmt.Sprintf(" first=%#x at=%s elapsed=%s", watch.firstStatus, watch.firstFault.UTC().Format(time.RFC3339Nano), now.Sub(watch.firstFault).Round(time.Millisecond))
	}
	if job.description != "" {
		detail += " pStatus=" + job.description
	}
	return detail
}
