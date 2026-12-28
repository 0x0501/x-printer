package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

func TestRemovalRequiresReviewedFault(t *testing.T) {
	watch := watchedSpool{lease{"ABCDEF0102030405", "lease-one"}, "Office", "4"}
	job := spoolEntry{id: "4", title: watch.title(), status: 0x2012, printed: 1}
	ref := watch.removalRef(job)
	if len(ref) != 32 {
		t.Fatal("missing reference")
	}
	for _, status := range []uint32{0, jobPrinting, jobSpooling, jobRetained, jobDeleting | jobError, jobPrinted | jobError, jobComplete | jobError} {
		other := job
		other.status = status
		if watch.removalRef(other) != "" {
			t.Errorf("unsafe state %#x", status)
		}
	}
	for _, changed := range []spoolEntry{
		{id: "4", title: "", status: 0x2012},
		{id: "4", title: "Someone else's document", status: 0x2012},
		{id: "5", title: job.title, status: 0x2012},
		{id: "4", title: job.title, status: 0x2012, printed: 2},
		{id: "4", title: job.title, status: jobPaused, printed: 1},
		{id: "4", title: job.title, status: job.status, printed: 1, pages: 2},
	} {
		if watch.removalRef(changed) == ref {
			t.Errorf("accepted changed job %+v", changed)
		}
	}
	var state windowsState
	state.inspect([]spoolEntry{{id: "1", status: jobPrinting}, {id: "2", title: "Private document", status: jobPaused}})
	if b := state.Blocker; b == nil || b.ID != 2 || b.Ref != "" || b.Job != "" {
		t.Fatalf("unverified job %+v", b)
	}
	state.inspect([]spoolEntry{{id: "2", status: jobError | jobDeleted}})
	if state.Blocker != nil {
		t.Fatal("a deleted job still reports a blockage")
	}
	state.inspect(nil)
	if !state.Unreadable || state.Blocker != nil {
		t.Fatal("failed enumeration retained an old job")
	}
	row := jobInfo{ID: 4, Status: jobError, Document: windows.StringToUTF16Ptr(watch.title())}
	first := watch.removalRef(row.snapshot())
	row.Submitted.Year = 2026
	if first == watch.removalRef(row.snapshot()) {
		t.Fatal("a reused Windows job ID retained its old authorization")
	}
}

type removalPrinter struct {
	*testPrinter
	calls int
}

func (p *removalPrinter) removeJob(ctx context.Context, watch watchedSpool, ref string) error {
	p.calls++
	if watch.printer != "Office" || watch.removalRef(p.jobs[watch.printer][0]) != ref {
		return errChanged
	}
	return windows.ERROR_ACCESS_DENIED
}

func TestQueueRemovalRoundTrip(t *testing.T) {
	const cmdID = "11111111-1111-4111-8111-111111111111"
	reports := make(chan removalResult, 2)
	worker, server, item := printFixture(t, func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			Printers      []printer
			RemovalResult *removalResult
		}
		if r.URL.Path != "/api/device/heartbeat" || json.NewDecoder(r.Body).Decode(&input) != nil || len(input.Printers) != 1 {
			t.Error("unexpected request")
			w.WriteHeader(400)
			return
		}
		if input.RemovalResult != nil {
			reports <- *input.RemovalResult
			if len(reports) == 1 {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
		}
		if p := input.Printers[0]; p.Fault != "" {
			if p.Windows == nil || p.Windows.Status != 0x100000 || p.Windows.Blocker == nil || p.Windows.Blocker.ID != 4 || p.Windows.Blocker.Job != "1234567890ABCDEF" || p.Windows.Blocker.Ref == "" {
				t.Errorf("incomplete Windows report %+v", p.Windows)
			} else {
				fmt.Fprintf(w, `{"ok":true,"remove":{"id":%q,"printer":"Office","ref":%q,"ttlMs":15000}}`, cmdID, p.Windows.Blocker.Ref)
				return
			}
		}
		fmt.Fprint(w, `{"ok":true}`)
	})
	ctx := t.Context()
	queue := &removalPrinter{testPrinter: &testPrinter{jobs: map[string][]spoolEntry{"Office": {{id: "4", status: 0x2012, title: item.title()}}}}}
	worker.system = queue
	_, err := worker.local.db.Exec("INSERT INTO spool_watch VALUES(?,?,?,?,?,?)", server.base.String(), server.device, item.Printer, item.ID, item.Lease, "4")
	if err != nil {
		t.Fatal(err)
	}
	worker.scan(ctx)
	worker.state.Printers[0].Windows = &windowsState{Status: 0x100000}
	worker.state.Printers[0].Fault = "attention"
	drain := func() {
		if err := worker.drain(ctx, server, map[string]bool{}); err != nil {
			t.Fatal(err)
		}
	}
	advertise := func() {
		if _, err := worker.advertise(ctx, server, testProfile()); err != nil {
			t.Fatal(err)
		}
	}
	drain()
	advertise()
	if link := worker.snapshot().Connection; link.heading(true).key != "Connected · Printer fault" || link.state != connected {
		t.Fatalf("wrong heading %+v", link)
	}
	if chinese[worker.snapshot().Connection.heading(true).key] != "已连接 · 打印机异常" {
		t.Fatal("missing localized printer warning")
	}
	drain()
	drain()
	if queue.calls != 1 {
		t.Fatalf("duplicate or missing removal: %d", queue.calls)
	}
	if _, err := worker.advertise(ctx, server, testProfile()); err == nil || server.removalResult == nil {
		t.Fatal("lost removal receipt after a failed heartbeat")
	}
	drain()
	advertise()
	if len(reports) != 2 {
		t.Fatal("missing retried Windows error result")
	}
	if result := <-reports; result != <-reports || result.State != "failed" || result.Error != 5 || result.ID != cmdID {
		t.Fatalf("wrong result %+v", result)
	}
	drain()
	if queue.calls != 1 || server.removalResult != nil {
		t.Fatal("a repeated heartbeat command ran twice")
	}
	worker.state.Activity = notice{key: "Queue error", detail: "Office"}
	queue.jobs["Office"][0].status = jobPrinted
	drain()
	worker.scan(ctx)
	advertise()
	if len(reports) != 0 || queue.calls != 1 || len(worker.snapshot().Connection.faults) != 0 || worker.snapshot().Activity.key != "" {
		t.Fatal("a duplicate command affected recovery")
	}
}

func TestWindowsQueueReport(t *testing.T) {
	worker, server, item := printFixture(t, func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"ok":true}`)
	})
	worker.scan(t.Context())
	worker.state.Printers[0].Fault = "paper_jam"
	other := spoolEntry{id: "2", title: "Private document", status: jobPaused}
	raw := &windowsState{Status: 8, Blocker: other.blocker()}
	worker.state.Printers[0].Windows = raw
	held := queueBlock{watch: watchedSpool{item.lease, "Office", "4"}, job: spoolEntry{id: "4", title: item.title(), status: jobError}}
	server.spoolBlocked = map[string]queueBlock{"Office": held, "Backup": held}
	check := func(id uint32, unreadable, removable bool) {
		t.Helper()
		devices, err := worker.advertise(t.Context(), server, testProfile())
		link := worker.snapshot().Connection
		if err != nil || len(devices) != 1 || len(link.faults) != 1 || link.faults["Office"] != "paper_jam" {
			t.Fatalf("lost printer fault or advertised an unselected printer: %+v, %v", link, err)
		}
		state := devices[0].Windows
		if state == nil || state.Status != 8 || state.Unreadable != unreadable || state.Blocker == nil ||
			state.Blocker.ID != id || (state.Blocker.Ref != "") != removable {
			t.Fatalf("unexpected queue report: %+v", state)
		}
	}
	check(2, false, false)
	raw.inspect(nil)
	check(4, true, false)
	raw.inspect([]spoolEntry{held.job})
	check(4, false, true)
	if raw.Blocker.Ref != "" || raw.Blocker.Job != "" {
		t.Fatal("a heartbeat modified the discovery snapshot")
	}
}

func TestWindowsJobRemoval(t *testing.T) {
	if createVirtual == nil {
		t.Skip("requires -tags virtual")
	}
	output := filepath.Join(t.TempDir(), "test.pdf")
	system, cleanup, err := createVirtual(output)
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()
	watch := watchedSpool{lease: lease{"1234567890ABCDEF", "test-lease"}, printer: system.testName}
	name := windows.StringToUTF16Ptr(system.testName)
	var handle uintptr
	if ok, _, err := openPrinter.Call(uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(&handle)), 0); ok == 0 {
		t.Fatal(err)
	}
	defer closePrinter.Call(handle)
	doc := [3]*uint16{windows.StringToUTF16Ptr(watch.title()), windows.StringToUTF16Ptr(output), windows.StringToUTF16Ptr("RAW")}
	id, _, err := spooler.NewProc("StartDocPrinterW").Call(handle, 1, uintptr(unsafe.Pointer(&doc)))
	if id == 0 {
		t.Fatal(err)
	}
	defer spooler.NewProc("AbortPrinter").Call(handle)
	watch.spoolID = fmt.Sprint(id)
	const pauseJob = 1
	if ok, _, err := setJob.Call(handle, id, 0, 0, pauseJob); ok == 0 {
		t.Fatal(err)
	}
	block, ok := watch.blocker(spoolJobs(watch.printer))
	if !ok || block.report() == nil || block.report().Ref == "" {
		t.Fatalf("paused job not detected %+v", block)
	}
	devices, err := system.discover(t.Context())
	if err != nil || len(devices) != 1 || devices[0].Fault == "" || devices[0].Windows == nil ||
		devices[0].Windows.Blocker == nil || devices[0].Windows.Blocker.ID != uint32(id) || devices[0].Windows.Blocker.Ref != "" {
		t.Fatalf("a paused job must be visible before review without enabling deletion: %+v, %v", devices, err)
	}
	driver := printSystem{}
	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	if err := driver.removeJob(canceled, watch, block.report().Ref); !errors.Is(err, errChanged) {
		t.Fatalf("accepted canceled removal %v", err)
	}
	if err := driver.removeJob(t.Context(), watch, strings.Repeat("a", 32)); !errors.Is(err, errChanged) {
		t.Fatalf("accepted stale removal %v", err)
	}
	if err := driver.removeJob(t.Context(), watch, block.report().Ref); err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); {
		jobs := spoolJobs(watch.printer)
		if jobs != nil && (len(jobs) == 0 || jobs[0].status&(jobDeleting|jobDeleted) != 0) {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("Windows did not start deleting the paused test job")
}

func TestFirstHeartbeatAfterReview(t *testing.T) {
	reports := make(chan printer, 1)
	worker, server, item := printFixture(t, func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Printers []printer }
		if r.URL.Path == "/api/device/heartbeat" && json.NewDecoder(r.Body).Decode(&body) == nil && len(body.Printers) > 0 {
			reports <- body.Printers[0]
		}
		fmt.Fprint(w, `{"ok":true}`)
	})
	if _, err := worker.local.db.Exec("INSERT INTO spool_watch VALUES(?,?,?,?,?,?)", server.base.String(), server.device, item.Printer, item.ID, item.Lease, "4"); err != nil {
		t.Fatal(err)
	}
	profile := testProfile()
	profile.URL = server.base.String()
	worker.system = &testPrinter{jobs: map[string][]spoolEntry{"Office": {{id: "4", status: jobError, title: item.title()}}}}
	worker.scan(t.Context())
	if err := worker.session(t.Context(), profile, true); err != nil {
		t.Fatal(err)
	}
	if len(reports) != 1 {
		t.Fatal("missing initial printer report")
	}
	if first := <-reports; first.Fault != "attention" || first.Windows == nil || first.Windows.Blocker == nil || first.Windows.Blocker.Ref == "" {
		t.Fatalf("stalled job missing on first heartbeat: %+v", first)
	}
}

func TestRemovalRechecksLocalState(t *testing.T) {
	watch := watchedSpool{lease{"1234567890ABCDEF", "first"}, "Office", "4"}
	job := spoolEntry{id: "4", status: jobError, title: watch.title()}
	queue := &removalPrinter{testPrinter: &testPrinter{jobs: map[string][]spoolEntry{"Office": {job}}}}
	worker := &station{system: queue}
	for _, scenario := range []string{"expired", "recovered", "printed page", "unknown owner", "unreadable", "storage failure", "wrong queue", "revoked"} {
		t.Run(scenario, func(t *testing.T) {
			server := testAPI(t, testProfile())
			server.removal = &removal{ID: "11111111-1111-4111-8111-111111111111", Printer: "Office", Ref: watch.removalRef(job), deadline: time.Now().Add(time.Second)}
			block := queueBlock{watch: watch, job: job}
			switch scenario {
			case "expired":
				server.removal.deadline = time.Now().Add(-time.Second)
			case "recovered":
				block.job.status = jobPrinting
			case "printed page":
				block.job.printed++
			case "unknown owner":
				block.job.title = ""
			case "unreadable":
				block.unreadable = true
			case "storage failure":
				server.storageFailed.Store(true)
			case "wrong queue":
				server.removal.Printer = "Backup"
			case "revoked":
				server.revoke()
			}
			worker.processRemoval(t.Context(), server, map[string]queueBlock{"Office": block})
			if queue.calls != 0 || server.removalResult == nil || server.removalResult.State != "changed" {
				t.Fatalf("unsafe removal, calls=%d, result=%+v", queue.calls, server.removalResult)
			}
		})
	}
}

func TestInterruptedPrintingIsBusyWithoutFault(t *testing.T) {
	worker, server, item := printFixture(t, func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"ok":true}`)
	})
	if err := worker.local.begin(server, event{item.lease, server.device, unsubmitted, ""}, item); err != nil {
		t.Fatal(err)
	}
	run := execution{local: worker.local, server: server, lease: item.lease}
	if err := run.submitting(); err != nil {
		t.Fatal(err)
	}
	if err := run.submitted("4"); err != nil {
		t.Fatal(err)
	}
	worker.system = &testPrinter{jobs: map[string][]spoolEntry{"Office": {{id: "4", status: jobPrinting, title: item.title()}}}}
	worker.scan(t.Context())
	unavailable := map[string]bool{}
	if err := worker.drain(t.Context(), server, unavailable); err != nil || !unavailable["Office"] {
		t.Fatalf("active print did not hold the queue: %v", err)
	}
	devices, err := worker.advertise(t.Context(), server, testProfile())
	if err != nil || len(devices) != 1 || devices[0].Fault != "" || devices[0].Windows != nil {
		t.Fatalf("normal printing flagged as a fault: %+v, %v", devices, err)
	}
}
