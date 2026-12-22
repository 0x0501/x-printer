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

type spoolEntry struct {
	id, title string
	status    uint32
	custom    bool
}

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
	var size, count uint32
	enumJobs.Call(handle, 0, 1024, 1, 0, 0, uintptr(unsafe.Pointer(&size)), uintptr(unsafe.Pointer(&count)))
	if size < uint32(unsafe.Sizeof(jobInfo{})) || size > 16<<20 {
		return nil
	}
	buffer := make([]byte, size)
	ok, _, _ = enumJobs.Call(handle, 0, 1024, 1, uintptr(unsafe.Pointer(&buffer[0])), uintptr(size), uintptr(unsafe.Pointer(&size)), uintptr(unsafe.Pointer(&count)))
	if ok == 0 || count > uint32(len(buffer))/uint32(unsafe.Sizeof(jobInfo{})) {
		return nil
	}
	entries := make([]spoolEntry, 0, count)
	for _, row := range unsafe.Slice((*jobInfo)(unsafe.Pointer(&buffer[0])), count) {
		if row.Document != nil {
			entries = append(entries, spoolEntry{
				id: strconv.FormatUint(uint64(row.ID), 10), title: windows.UTF16PtrToString(row.Document),
				status: row.Status, custom: row.Description != nil && *row.Description != 0,
			})
		}
	}
	runtime.KeepAlive(buffer)
	return entries
}

func (entry pendingEvent) match(jobs []spoolEntry) (string, phase) {
	const (
		spooling   = 0x08
		inProgress = 0x10
		printed    = 0x80
		retained   = 0x2000
		complete   = 0x1000
	)
	var match *spoolEntry
	for index := range jobs {
		candidate := &jobs[index]
		if candidate.title != entry.title() {
			continue
		}
		if match != nil || candidate.id == "" || (entry.spoolID != "" && candidate.id != entry.spoolID) {
			return "", review
		}
		match = candidate
	}
	if match == nil || match.custom {
		return "", review
	}
	if match.status&printed != 0 && match.status & ^uint32(printed|complete|retained) == 0 {
		return match.id, completed
	}
	if match.status&(spooling|inProgress) != 0 && match.status & ^uint32(spooling|inProgress) == 0 {
		return match.id, printing
	}
	return match.id, review
}
