package main

import (
	"runtime"
	"strconv"
	"unsafe"

	"golang.org/x/sys/windows"
)

var enumJobs = spooler.NewProc("EnumJobsW")

type jobInfo struct {
	ID                                                      uint32
	Printer, Machine, User, Document, DataType, Description *uint16
	Status, Priority, Position, Pages, Printed              uint32
	Submitted                                               windows.Systemtime
}

func (row *jobInfo) snapshot() spoolEntry {
	return spoolEntry{
		id:          strconv.FormatUint(uint64(row.ID), 10),
		title:       windows.UTF16PtrToString(row.Document),
		status:      row.Status,
		description: windows.UTF16PtrToString(row.Description),
		printed:     row.Printed,
		pages:       row.Pages,
		submitted:   row.Submitted,
	}
}

// A nil snapshot means enumeration failed. An empty snapshot confirms an empty queue.
func spoolJobs(printer string) []spoolEntry {
	name, err := windows.UTF16PtrFromString(printer)
	if err != nil {
		return nil
	}
	var handle uintptr
	ok, _, _ := openPrinter.Call(uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(&handle)), 0)
	if ok == 0 {
		return nil
	}
	defer closePrinter.Call(handle)
	const allJobs = 0xffffffff
	var size, count uint32
	ok, _, _ = enumJobs.Call(handle, 0, allJobs, 1, 0, 0, uintptr(unsafe.Pointer(&size)), uintptr(unsafe.Pointer(&count)))
	if ok != 0 && count == 0 {
		return []spoolEntry{}
	}
	if size < uint32(unsafe.Sizeof(jobInfo{})) || size > 16<<20 {
		return nil
	}
	buffer := make([]byte, size)
	ok, _, _ = enumJobs.Call(handle, 0, allJobs, 1, uintptr(unsafe.Pointer(&buffer[0])), uintptr(size), uintptr(unsafe.Pointer(&size)), uintptr(unsafe.Pointer(&count)))
	if ok == 0 || count > uint32(len(buffer))/uint32(unsafe.Sizeof(jobInfo{})) {
		return nil
	}
	entries := make([]spoolEntry, 0, count)
	for _, row := range unsafe.Slice((*jobInfo)(unsafe.Pointer(&buffer[0])), count) {
		entries = append(entries, row.snapshot())
	}
	runtime.KeepAlive(buffer)
	return entries
}

func (entry pendingEvent) match(jobs []spoolEntry) (spoolEntry, phase) {
	var match *spoolEntry
	for index := range jobs {
		candidate := &jobs[index]
		if candidate.title != entry.title() {
			continue
		}
		if match != nil || candidate.id == "" || (entry.spoolID != "" && candidate.id != entry.spoolID) {
			return spoolEntry{}, review
		}
		match = candidate
	}
	if match == nil {
		return spoolEntry{}, review
	}
	if match.description != "" {
		return *match, review
	}
	if confirmedPrinted(match.status) {
		return *match, completed
	}
	if match.status&(jobSpooling|jobPrinting) != 0 && match.status & ^uint32(jobSpooling|jobPrinting) == 0 {
		return *match, printing
	}
	return *match, review
}
