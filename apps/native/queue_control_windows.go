package main

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"regexp"
	"runtime"
	"strconv"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

type windowsState struct {
	Status     uint32        `json:"status"`
	Attributes uint32        `json:"attributes"`
	Unreadable bool          `json:"unreadable,omitempty"`
	Blocker    *queueBlocker `json:"blocker,omitempty"`
}

type queueBlocker struct {
	ID      uint32  `json:"id"`
	Status  *uint32 `json:"status,omitempty"`
	Printed uint32  `json:"printed"`
	Job     string  `json:"job,omitempty"`
	Ref     string  `json:"ref,omitempty"`
}

func (state *windowsState) inspect(jobs []spoolEntry) {
	state.Unreadable = jobs == nil
	state.Blocker = nil
	for _, job := range jobs {
		if job.stalled() {
			state.Blocker = job.blocker()
			return
		}
	}
}

func (job spoolEntry) stalled() bool {
	const terminal = jobDeleting | jobDeleted | jobComplete | jobPrinted | jobRestart
	return job.status&jobFaults != 0 && job.status&terminal == 0
}

func (job spoolEntry) blocker() *queueBlocker {
	id, err := strconv.ParseUint(job.id, 10, 32)
	if err != nil || id == 0 {
		return nil
	}
	return &queueBlocker{ID: uint32(id), Status: &job.status, Printed: job.printed}
}

type queueBlock struct {
	watch      watchedSpool
	job        spoolEntry
	unreadable bool
}

func (block queueBlock) report() *queueBlocker {
	if block.unreadable {
		id, _ := strconv.ParseUint(block.watch.spoolID, 10, 32)
		if id == 0 {
			return nil
		}
		return &queueBlocker{ID: uint32(id), Job: block.watch.ID}
	}
	result := block.job.blocker()
	if result != nil {
		result.Job = block.watch.ID
		result.Ref = block.watch.removalRef(block.job)
	}
	return result
}

// Only a previously reviewed handoff with a matching lease title can be removed.
// Never send document names, owners or leases to the dashboard.
func (watch watchedSpool) removalRef(job spoolEntry) string {
	if watch.ID == "" || watch.Lease == "" || watch.spoolID != job.id || job.title != watch.title() || !job.stalled() {
		return ""
	}
	digest := sha256.Sum256([]byte(fmt.Sprintf("%s\x00%s\x00%s\x00%d\x00%d\x00%d\x00%v", watch.printer, job.title, job.id, job.status, job.printed, job.pages, job.submitted)))
	return fmt.Sprintf("%x", digest[:16])
}

type removal struct {
	ID       string `json:"id"`
	Printer  string `json:"printer"`
	Ref      string `json:"ref"`
	TTL      int    `json:"ttlMs"`
	deadline time.Time
}

type removalResult struct {
	ID    string `json:"id"`
	State string `json:"state"`
	Error uint32 `json:"error,omitempty"`
}

type jobRemover interface {
	removeJob(context.Context, watchedSpool, string) error
}

var (
	setJob     = spooler.NewProc("SetJobW")
	errChanged = errors.New("Windows job changed")
	commandID  = regexp.MustCompile(`^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$`)
)

func (system printSystem) removeJob(ctx context.Context, watch watchedSpool, ref string) error {
	name, err := windows.UTF16PtrFromString(watch.printer)
	id, parseErr := strconv.ParseUint(watch.spoolID, 10, 32)
	if err != nil || parseErr != nil || id == 0 || ref == "" || system.testName != "" || ctx.Err() != nil {
		return errChanged
	}
	var handle uintptr
	ok, _, err := openPrinter.Call(uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(&handle)), 0)
	if ok == 0 {
		return err
	}
	defer closePrinter.Call(handle)
	var size uint32
	_, _, err = getJob.Call(handle, uintptr(id), 1, 0, 0, uintptr(unsafe.Pointer(&size)))
	if errors.Is(err, windows.ERROR_INVALID_PARAMETER) {
		return errChanged
	}
	if !errors.Is(err, windows.ERROR_INSUFFICIENT_BUFFER) {
		return err
	}
	if size < uint32(unsafe.Sizeof(jobInfo{})) || size > 16<<20 {
		return errChanged
	}
	data := make([]byte, size)
	ok, _, err = getJob.Call(handle, uintptr(id), 1, uintptr(unsafe.Pointer(&data[0])), uintptr(size), uintptr(unsafe.Pointer(&size)))
	if ok == 0 {
		if errors.Is(err, windows.ERROR_INVALID_PARAMETER) {
			return errChanged
		}
		return err
	}
	current := (*jobInfo)(unsafe.Pointer(&data[0])).snapshot()
	runtime.KeepAlive(data)
	if watch.removalRef(current) != ref || ctx.Err() != nil {
		return errChanged
	}
	const jobControlDelete = 5
	if ok, _, err := setJob.Call(handle, uintptr(id), 0, 0, jobControlDelete); ok == 0 {
		return err
	}
	return nil
}

// The queue worker serializes removal with job selection. Its snapshot must
// still match the one authorized by the administrator on the last heartbeat.
func (station *station) processRemoval(ctx context.Context, server *api, blocked map[string]queueBlock) {
	server.mu.Lock()
	request := server.removal
	if request == nil || server.processed[request.ID] {
		server.mu.Unlock()
		return
	}
	if server.processed == nil {
		server.processed = make(map[string]bool)
	}
	server.processed[request.ID] = true
	server.mu.Unlock()
	result := &removalResult{ID: request.ID, State: "changed"}
	block := blocked[request.Printer]
	remover, supported := station.system.(jobRemover)
	select {
	case <-server.denied:
		supported = false
	default:
	}
	if supported && request.Ref != "" && !block.unreadable && block.watch.printer == request.Printer &&
		!server.storageFailed.Load() && block.watch.removalRef(block.job) == request.Ref {
		deadline, cancel := context.WithDeadline(ctx, request.deadline)
		defer cancel()
		if deadline.Err() == nil {
			err := remover.removeJob(deadline, block.watch, request.Ref)
			switch {
			case err == nil:
				result.State = "accepted"
			case !errors.Is(err, errChanged):
				result.State = "failed"
				var code syscall.Errno
				if errors.As(err, &code) {
					result.Error = uint32(code)
				}
			}
		}
	}
	server.mu.Lock()
	server.removal = nil
	server.removalResult = result
	server.mu.Unlock()
}
