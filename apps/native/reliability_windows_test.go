package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
	"unicode/utf8"

	"x-printer/internal/pdfium"

	"github.com/timzifer/goprint"
)

type testPrinter struct {
	prints atomic.Int32
	run    func(context.Context, string) error
	reject error
	jobs   map[string][]spoolEntry
}

func (system *testPrinter) spoolJobs(name string) []spoolEntry {
	if jobs, ok := system.jobs[name]; ok {
		return jobs
	}
	if jobs := spoolJobs(name); jobs != nil {
		return jobs
	}
	return []spoolEntry{}
}

func (system *testPrinter) discover(context.Context) ([]printer, error) {
	return []printer{{Name: "Office"}, {Name: "Backup"}}, nil
}

func (system *testPrinter) print(ctx context.Context, id string, _ []byte, _ goprint.Settings, run *execution) error {
	if system.reject != nil {
		return system.reject
	}
	system.prints.Add(1)
	if err := run.submitted("37"); err != nil {
		return err
	}
	if system.run != nil {
		return system.run(ctx, id)
	}
	return nil
}

func printFixture(test *testing.T, handler http.HandlerFunc) (*station, *api, *job) {
	test.Helper()
	server := httptest.NewServer(handler)
	test.Cleanup(server.Close)
	profile := testProfile()
	profile.URL = server.URL
	client := testAPI(test, profile)
	local, err := openStore(filepath.Join(test.TempDir(), "queue.sqlite3"))
	if err != nil {
		test.Fatal(err)
	}
	worker := &station{local: local, system: &testPrinter{}}
	test.Cleanup(func() { worker.local.close() })
	client.local = local
	item := &job{lease: lease{"1234567890ABCDEF", "first"}, Printer: "Office", URL: "/test.pdf",
		Settings: settings{"A4", "portrait", false, false, 1}, SHA256: fmt.Sprintf("%x", sha256.Sum256(samplePDF()))}
	return worker, client, item
}

func TestConcurrentSubmissionLeases(test *testing.T) {
	worker, server, item := printFixture(test, nil)
	prepare := func(name string) execution {
		item.Lease = name
		message := event{item.lease, server.device, unsubmitted, ""}
		if err := worker.local.begin(server, message, item); err != nil {
			test.Fatal(err)
		}
		return execution{local: worker.local, server: server, lease: item.lease}
	}
	first, second := prepare("one"), prepare("two")
	results := make(chan error, 2)
	go func() { results <- first.submitting() }()
	go func() { results <- second.submitting() }()
	var admitted, held int
	for range 2 {
		switch err := <-results; err {
		case nil:
			admitted++
		case errAlreadyExecuted:
			held++
		default:
			test.Fatal(err)
		}
	}
	if admitted != 1 || held != 1 {
		test.Fatalf("got %d spooler handoffs and %d reviews", admitted, held)
	}
	item.Reprint++
	reprint := prepare("authorized")
	if err := reprint.submitting(); err != nil {
		test.Fatal(err)
	}
}

func TestInterruptedDownloadAndLostReceipt(test *testing.T) {
	var downloads, receipts atomic.Int32
	var restored atomic.Bool
	worker, server, item := printFixture(test, func(response http.ResponseWriter, request *http.Request) {
		if request.Method == "GET" {
			switch downloads.Add(1) {
			case 1:
				response.Header().Set("Content-Length", "500")
				fmt.Fprint(response, "%PDF-")
			case 2:
				response.WriteHeader(503)
			default:
				response.Write(samplePDF())
			}
			return
		}
		var message event
		json.NewDecoder(request.Body).Decode(&message)
		if message.State == completed && receipts.Add(1) == 1 {
			response.WriteHeader(503)
			return
		}
		if message.State == reconcile {
			restored.Store(true)
		}
		fmt.Fprint(response, `{"ok":true}`)
	})
	devices := []printer{{Name: "Office"}}
	if err := worker.execute(test.Context(), server, item, devices); err == nil {
		test.Fatal("missing delivery failure")
	}
	if downloads.Load() != 3 {
		test.Fatal("download did not retry safely")
	}
	path := strings.TrimSuffix(worker.local.lock.Name(), ".lock")
	worker.local.close()
	reopened, err := openStore(path)
	if err != nil {
		test.Fatal(err)
	}
	worker.local, server.local = reopened, reopened
	if err := worker.drain(test.Context(), server, nil); err != nil {
		test.Fatal(err)
	}
	var saved int
	if err := reopened.db.QueryRow(`SELECT count(*) FROM outbox WHERE execution_state='completed' AND receipt='accepted'
		AND submitted_at IS NOT NULL AND completed_at IS NOT NULL AND reported_at IS NOT NULL AND pdf_sha256=? AND spooler_job_id='37'`, item.SHA256).Scan(&saved); err != nil || saved != 1 || receipts.Load() != 2 {
		test.Fatalf("missing lifecycle or receipt: %v %d %d", err, saved, receipts.Load())
	}
	item.Lease = "restored"
	if err := worker.execute(test.Context(), server, item, devices); err != nil {
		test.Fatal(err)
	}
	if !restored.Load() || worker.system.(*testPrinter).prints.Load() != 1 {
		test.Fatal("old backup caused duplicate printing")
	}
	item.Reprint++
	item.Lease = "authorized"
	if err := worker.execute(test.Context(), server, item, devices); err != nil {
		test.Fatal(err)
	}
	if worker.system.(*testPrinter).prints.Load() != 2 {
		test.Fatal("admin reprint blocked")
	}
}

func TestFaultAfterSpoolingRequiresReview(test *testing.T) {
	var reviews atomic.Int32
	worker, server, item := printFixture(test, func(response http.ResponseWriter, request *http.Request) {
		if request.Method == "GET" {
			response.Write(samplePDF())
			return
		}
		var message event
		json.NewDecoder(request.Body).Decode(&message)
		if message.State == review {
			reviews.Add(1)
		}
		fmt.Fprint(response, `{"ok":true}`)
	})
	backend := worker.system.(*testPrinter)
	backend.run = func(context.Context, string) error { return printerFault("paper_jam") }
	devices := []printer{{Name: item.Printer}}
	if err := worker.execute(test.Context(), server, item, devices); !errors.Is(err, printerFault("paper_jam")) {
		test.Fatalf("expected a paper jam, got %v", err)
	}
	item.Lease = "replayed"
	if err := worker.execute(test.Context(), server, item, devices); err != nil {
		test.Fatal(err)
	}
	if reviews.Load() != 1 || backend.prints.Load() != 1 {
		test.Fatal("a fault after spooling must require review before a reprint")
	}
}

func TestDriverRejectsSettingsBeforeSpooling(test *testing.T) {
	var reports atomic.Int32
	worker, server, item := printFixture(test, func(response http.ResponseWriter, request *http.Request) {
		if request.Method == "GET" {
			response.Write(samplePDF())
			return
		}
		var message event
		json.NewDecoder(request.Body).Decode(&message)
		if message.State == unsupported && message.Detail == "capability" {
			reports.Add(1)
		} else if message.State != printing {
			test.Errorf("unexpected report %s", message.State)
		}
		fmt.Fprint(response, `{"ok":true}`)
	})
	backend := worker.system.(*testPrinter)
	backend.reject = errUnsupportedSettings
	err := worker.execute(test.Context(), server, item, []printer{{Name: item.Printer}})
	if !errors.Is(err, errUnsupportedSettings) || reports.Load() != 1 || backend.prints.Load() != 0 {
		test.Fatalf("expected a single rejection before spooling, got %v", err)
	}
	rows, err := worker.local.history()
	if err != nil || len(rows) != 1 || rows[0].Status != "Failed" || rows[0].Detail != "" {
		test.Fatalf("expected acknowledged failure, got %+v, %v", rows, err)
	}
}

func TestPDFiumFailureReceipt(test *testing.T) {
	for _, submitted := range []bool{false, true} {
		expected, detail := unsubmitted, "printing"
		if submitted {
			expected, detail = review, "reconciliation"
		}
		test.Run(string(expected), func(test *testing.T) {
			var receipts atomic.Int32
			worker, server, item := printFixture(test, func(response http.ResponseWriter, request *http.Request) {
				if request.Method == "GET" {
					response.Write(samplePDF())
					return
				}
				var message event
				json.NewDecoder(request.Body).Decode(&message)
				if message.State == expected && message.Detail == detail {
					receipts.Add(1)
				} else if message.State != printing {
					test.Errorf("unexpected event %+v", message)
				}
				fmt.Fprint(response, `{"ok":true}`)
			})
			backend := worker.system.(*testPrinter)
			failure := fmt.Errorf("PDFium %s: %w: FPDF_LoadMemDocument64 failed (PDFium error 3)", pdfium.Build, errPDFiumPreparation)
			if submitted {
				failure = fmt.Errorf("PDFium %s: page 2: FPDF_RenderPage failed", pdfium.Build)
				backend.run = func(context.Context, string) error { return failure }
			} else {
				backend.reject = failure
			}
			err := worker.execute(test.Context(), server, item, []printer{{Name: item.Printer}})
			if !errors.Is(err, failure) || receipts.Load() != 1 {
				test.Fatalf("expected one %s receipt, got %v", expected, err)
			}
			prior, err := worker.local.executed(server, item)
			if err != nil || prior != submitted || backend.prints.Load() > 1 {
				test.Fatalf("wrong handoff state: %v, %v", prior, err)
			}
			var diagnostic string
			err = worker.local.db.QueryRow("SELECT detail FROM incidents WHERE job=? AND code=?", item.ID, detail).Scan(&diagnostic)
			if err != nil || !strings.Contains(diagnostic, failure.Error()) {
				test.Fatalf("missing engine details %q, %v", diagnostic, err)
			}
		})
	}
}

func TestWindowsCrashReconciliation(test *testing.T) {
	entry := pendingEvent{event: event{lease: lease{"1234567890ABCDEF", "original"}}, spoolID: "42"}
	printed := spoolEntry{id: "42", title: entry.title(), status: 0x80}
	for _, example := range []struct {
		jobs     []spoolEntry
		expected phase
	}{
		{nil, review}, {[]spoolEntry{printed}, completed}, {[]spoolEntry{printed, printed}, review},
		{[]spoolEntry{{id: "43", title: entry.title(), status: 0x80}}, review},
		{[]spoolEntry{{id: "42", title: "unrelated", status: 0x80}}, review},
		{[]spoolEntry{{id: "42", title: entry.title(), status: 0x1000}}, review},
		{[]spoolEntry{{id: "42", title: entry.title(), status: jobComplete | jobRetained}}, review},
		{[]spoolEntry{{id: "42", title: entry.title(), status: jobDeleted}}, review},
		{[]spoolEntry{{id: "42", title: entry.title(), status: 0x10}}, printing},
		{[]spoolEntry{{id: "42", title: entry.title(), status: 0x82}}, review},
		{[]spoolEntry{{id: "42", title: entry.title(), status: 0x80, description: "check tray"}}, review},
	} {
		if _, state := entry.match(example.jobs); state != example.expected {
			test.Fatalf("unsafe match %+v", example.jobs)
		}
	}
	failed := spoolEntry{id: "42", title: entry.title(), status: 0x2012, description: "check tray", printed: 2, pages: 11}
	if found, state := entry.match([]spoolEntry{failed}); state != review || found != failed {
		test.Fatal("lost Windows error after restart")
	}
	entry.spoolID = ""
	if found, state := entry.match([]spoolEntry{printed}); state != completed || found.id != "42" {
		test.Fatal("late spool ID not recovered")
	}
}

func TestSQLiteFullStopsPrinting(test *testing.T) {
	var requests atomic.Int32
	worker, server, item := printFixture(test, func(http.ResponseWriter, *http.Request) { requests.Add(1) })
	var pages int
	if _, err := worker.local.db.Exec(`CREATE TABLE pressure(data BLOB);
		CREATE TRIGGER fill_disk BEFORE INSERT ON outbox BEGIN INSERT INTO pressure VALUES(zeroblob(1048576)); END`); err != nil {
		test.Fatal(err)
	}
	if err := worker.local.db.QueryRow("PRAGMA page_count").Scan(&pages); err != nil {
		test.Fatal(err)
	}
	if _, err := worker.local.db.Exec(fmt.Sprintf("PRAGMA max_page_count=%d", pages)); err != nil {
		test.Fatal(err)
	}
	devices := []printer{{Name: "Office"}}
	err := worker.execute(test.Context(), server, item, devices)
	if err == nil || !strings.Contains(err.Error(), "full") {
		test.Fatalf("expected SQLITE_FULL, got %v", err)
	}
	if _, err := worker.nextJob(test.Context(), server, devices, nil); err == nil || requests.Load() != 0 || worker.system.(*testPrinter).prints.Load() != 0 {
		test.Fatal("station accepted work without a durable journal")
	}
}

func TestRetryAfterAndRevocation(test *testing.T) {
	var calls atomic.Int32
	_, server, _ := printFixture(test, func(response http.ResponseWriter, request *http.Request) {
		if calls.Add(1) == 1 {
			response.Header().Set("Retry-After", "30")
			response.WriteHeader(429)
			return
		}
		response.WriteHeader(401)
	})
	for range 2 {
		_, err := server.claim(test.Context(), []string{"Office"})
		if err == nil || backoff(0, err) < 29*time.Second {
			test.Fatal("ignored Retry-After")
		}
	}
	if calls.Load() != 1 {
		test.Fatal("repeated a throttled request")
	}
	if !errors.Is(server.heartbeat(test.Context(), true, nil), errUnauthorized) {
		test.Fatal("missed revocation")
	}
	if _, err := server.claim(test.Context(), []string{"Office"}); !errors.Is(err, errUnauthorized) || calls.Load() != 2 {
		test.Fatal("claimed after 401")
	}
	if faultFor(16, 0) != "paper_out" || faultFor(8, 0) != "paper_jam" || faultFor(128, 0) != "offline" {
		test.Fatal("incorrect printer status")
	}
}

func TestDiagnosticNetwork(test *testing.T) {
	ethernet := diagnosticNetwork{net.ParseIP("192.0.2.5"), "02:00:00:00:00:01"}
	wifi := diagnosticNetwork{net.ParseIP("2001:db8::5"), "02:00:00:00:00:02"}
	tunnel := diagnosticNetwork{LocalIP: net.ParseIP("10.0.0.5")}
	networks := []diagnosticNetwork{wifi, ethernet, tunnel}
	for _, sample := range []struct {
		preferred net.IP
		want      diagnosticNetwork
	}{
		{ethernet.LocalIP, ethernet},
		{wifi.LocalIP, wifi},
		{tunnel.LocalIP, tunnel},
		{net.IPv4(127, 0, 0, 1), ethernet},
		{nil, ethernet},
	} {
		got := networkFor(sample.preferred, networks)
		if !got.LocalIP.Equal(sample.want.LocalIP) || got.MAC != sample.want.MAC {
			test.Fatalf("wrong adapter for %v: %v", sample.preferred, got)
		}
	}
	empty, err := json.Marshal(networkFor(nil, nil))
	if err != nil || string(empty) != "{}" {
		test.Fatal("missing network metadata must be omitted")
	}
}

func TestDiagnosticReplayExcludesSecrets(test *testing.T) {
	var deliveries atomic.Int32
	expected := networkFor(nil, activeNetworks())
	worker, server, _ := printFixture(test, func(response http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/api/device/heartbeat" {
			fmt.Fprint(response, `{"ok":true}`)
			return
		}
		body, _ := io.ReadAll(request.Body)
		var network diagnosticNetwork
		if json.Unmarshal(body, &network) != nil || !network.LocalIP.Equal(expected.LocalIP) || network.MAC != expected.MAC {
			test.Error("diagnostic did not include the local IP and MAC from the same adapter")
		}
		if strings.Contains(string(body), "private") || strings.Contains(string(body), testProfile().Token) || !strings.Contains(string(body), `"crash"`) {
			test.Error("diagnostic payload missing crash or contains sensitive data")
		}
		if !strings.Contains(string(body), `"detail":"Windows job 37: 纸张卡住"`) {
			test.Error("missing Windows error on diagnostic replay")
		}
		if deliveries.Add(1) == 1 {
			response.WriteHeader(503)
			return
		}
		fmt.Fprint(response, `{"ok":true}`)
	})
	for range 2 {
		if err := server.startSession(worker.local); err != nil {
			test.Fatal(err)
		}
	}
	defer server.endSession()
	if err := server.heartbeat(test.Context(), true, nil); err != nil || !server.heartbeatIP.IsLoopback() {
		test.Fatal("missing local address of the heartbeat connection", err)
	}
	server.note("download", "1234567890ABCDEF", errors.New("private signed URL "+testProfile().Token))
	server.note("reconciliation", "1234567890ABCDEF", errors.New("Windows job 37:\r\n纸张卡住"))
	server.note("printing", "1234567890ABCDEF", errors.New("Windows submission: "+testProfile().Token+` C:\private data\report.pdf`))
	server.note("printing", "1234567890ABCDEF", errors.New("load PDF: https://private.example/?signature=private"))
	if err := server.flushIncidents(test.Context()); err == nil {
		test.Fatal("expected transient error")
	}
	for range 2 {
		if err := server.flushIncidents(test.Context()); err != nil {
			test.Fatal(err)
		}
	}
	if deliveries.Load() != 2 {
		test.Fatal("diagnostics lost or replayed after successful delivery")
	}
}

func TestPrintFailureDiagnostic(test *testing.T) {
	var reported, uploaded atomic.Bool
	worker, server, item := printFixture(test, func(response http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/test.pdf":
			response.Write(samplePDF())
			return
		case "/api/device/event":
			var message event
			json.NewDecoder(request.Body).Decode(&message)
			if message.State == review {
				reported.Store(message.Detail == "printing")
			}
		case "/api/device/diagnostics":
			var batch struct{ Events []incident }
			if err := json.NewDecoder(request.Body).Decode(&batch); err != nil || len(batch.Events) != 1 {
				test.Errorf("expected one diagnostic: %+v, %v", batch, err)
				break
			}
			entry := batch.Events[0]
			if entry.Job != "1234567890ABCDEF" || entry.Code != "printing" ||
				!strings.Contains(entry.Detail, "Win32 5: Windows submission: OpenPrinterW:") {
				test.Errorf("wrong print diagnostic: %+v", entry)
			}
			uploaded.Store(true)
		}
		fmt.Fprint(response, `{"ok":true}`)
	})
	worker.system.(*testPrinter).reject = fmt.Errorf("Windows submission: OpenPrinterW: %w", syscall.Errno(5))
	if err := worker.execute(test.Context(), server, item, []printer{{Name: item.Printer}}); !errors.Is(err, syscall.Errno(5)) {
		test.Fatal("expected access denied", err)
	}
	if err := server.flushIncidents(test.Context()); err != nil || !reported.Load() || !uploaded.Load() {
		test.Fatal("expected review plus a separate device diagnostic", err)
	}
}

func TestDiagnosticUpgrade(test *testing.T) {
	path := filepath.Join(test.TempDir(), "station.sqlite3")
	legacy, err := sql.Open("sqlite", path)
	if err != nil {
		test.Fatal(err)
	}
	_, err = legacy.Exec(`CREATE TABLE incidents(origin,device,event_id PRIMARY KEY,code,job,status,occurred_at);
		INSERT INTO incidents VALUES('origin','device','existing','crash','',0,'before')`)
	legacy.Close()
	if err != nil {
		test.Fatal(err)
	}
	for range 2 {
		local, err := openStore(path)
		if err != nil {
			test.Fatal(err)
		}
		var detail string
		err = local.db.QueryRow("SELECT detail FROM incidents WHERE event_id='existing'").Scan(&detail)
		local.close()
		if err != nil || detail != "" {
			test.Fatal("legacy incident did not survive upgrade", detail, err)
		}
	}
}

func TestDiagnosticBatchLimit(test *testing.T) {
	var received atomic.Int32
	_, server, item := printFixture(test, func(response http.ResponseWriter, request *http.Request) {
		var batch struct{ Events []incident }
		if err := json.NewDecoder(request.Body).Decode(&batch); err != nil || request.ContentLength > 8192 {
			test.Errorf("invalid diagnostic batch (%d bytes): %v", request.ContentLength, err)
		}
		for _, entry := range batch.Events {
			if len(entry.Detail) > 512 || !strings.HasSuffix(entry.Detail, "...") || strings.ContainsRune(entry.Detail, utf8.RuneError) {
				test.Errorf("invalid truncated detail %q", entry.Detail)
			}
		}
		received.Add(int32(len(batch.Events)))
		fmt.Fprint(response, `{"ok":true}`)
	})
	for range 20 {
		server.note("printing", item.ID, errors.New(strings.Repeat("纸<", 150)))
	}
	for range 21 {
		if err := server.flushIncidents(test.Context()); err != nil {
			test.Fatal(err)
		}
	}
	if received.Load() != 20 {
		test.Fatalf("delivered %d of 20 incidents", received.Load())
	}
}

func TestLegacyServerDiagnostic(test *testing.T) {
	var calls atomic.Int32
	_, server, item := printFixture(test, func(response http.ResponseWriter, request *http.Request) {
		body, _ := io.ReadAll(request.Body)
		calls.Add(1)
		if strings.Contains(string(body), `"detail"`) {
			response.WriteHeader(http.StatusBadRequest)
			return
		}
		if !strings.Contains(string(body), `"code":"printing"`) {
			test.Error("missing legacy incident")
		}
		fmt.Fprint(response, `{"ok":true}`)
	})
	server.note("printing", item.ID, errors.New("Windows submission failed"))
	for range 2 {
		if err := server.flushIncidents(test.Context()); err != nil {
			test.Fatal(err)
		}
	}
	if calls.Load() != 2 {
		test.Fatal("expected one legacy retry and no duplicate after acknowledgement")
	}
}

func TestPollingAndPrinterIsolation(test *testing.T) {
	ctx, cancel := context.WithTimeout(test.Context(), 15*time.Second)
	defer cancel()
	var sockets, claims atomic.Int32
	first := make(chan struct{})
	second := make(chan struct{})
	receipts := make(chan string, 4)
	worker, server, _ := printFixture(test, func(response http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/api/device/ws":
			sockets.Add(1)
			response.WriteHeader(503)
			return
		case "/api/device/claim":
			var input struct{ Printers []string }
			json.NewDecoder(request.Body).Decode(&input)
			index := claims.Add(1)
			if index != 2 && index != 3 {
				fmt.Fprint(response, `{"job":null}`)
				return
			}
			target := "Office"
			if index == 3 {
				if len(input.Printers) != 1 || input.Printers[0] != "Backup" {
					test.Error("busy queue offered for a second claim")
				}
				target = "Backup"
			}
			item := job{lease: lease{fmt.Sprintf("%016X", index), target}, Printer: target, URL: "/test.pdf",
				Settings: settings{"A4", "portrait", false, false, 1}, SHA256: fmt.Sprintf("%x", sha256.Sum256(samplePDF()))}
			json.NewEncoder(response).Encode(map[string]any{"job": item})
			return
		case "/test.pdf":
			response.Write(samplePDF())
			return
		case "/api/device/event":
			var message event
			json.NewDecoder(request.Body).Decode(&message)
			if message.State == completed {
				receipts <- message.ID
			} else if message.State != printing {
				test.Errorf("unexpected early report %s", message.State)
			}
		}
		fmt.Fprint(response, `{"ok":true}`)
	})
	worker.system.(*testPrinter).run = func(ctx context.Context, id string) error {
		if strings.HasSuffix(id, "2") {
			close(first)
			select {
			case <-second:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		select {
		case <-first:
			close(second)
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	profile := testProfile()
	profile.URL = server.base.String()
	profile.Printers = append(profile.Printers, "Backup")
	worker.scan(ctx)
	done := make(chan error, 1)
	go func() { done <- worker.session(ctx, profile, false) }()
	defer func() { cancel(); <-done }()
	for range 2 {
		select {
		case <-receipts:
		case <-ctx.Done():
			test.Fatal("polling or second queue stalled")
		}
	}
	if sockets.Load() < 2 || worker.system.(*testPrinter).prints.Load() != 2 {
		test.Fatal("failed to retry websocket or printed twice")
	}
}

func TestReviewSpoolWatch(t *testing.T) {
	var reports atomic.Int32
	worker, server, item := printFixture(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/device/event":
			var message event
			if err := json.NewDecoder(r.Body).Decode(&message); err != nil || message.State != review {
				t.Errorf("expected review, got %+v, %v", message, err)
			}
			reports.Add(1)
			w.WriteHeader(http.StatusConflict)
		case "/api/device/claim":
			var request struct{ Printers []string }
			if err := json.NewDecoder(r.Body).Decode(&request); err != nil || len(request.Printers) == 0 {
				t.Errorf("invalid claim: %+v, %v", request, err)
				return
			}
			fmt.Fprintf(w, `{"job":{"printer":%q}}`, request.Printers[0])
		case "/api/device/heartbeat":
			fmt.Fprint(w, `{"ok":true}`)
		}
	})
	if err := worker.local.begin(server, event{item.lease, server.device, unsubmitted, ""}, item); err != nil {
		t.Fatal(err)
	}
	run := execution{local: worker.local, server: server, lease: item.lease}
	if err := run.submitting(); err != nil {
		t.Fatal(err)
	}
	if err := run.submitted("37"); err != nil {
		t.Fatal(err)
	}
	if _, err := worker.local.db.Exec("UPDATE outbox SET submitted_at=?", time.Now().Add(-6*time.Minute).Format(time.RFC3339Nano)); err != nil {
		t.Fatal(err)
	}
	queue := &testPrinter{jobs: make(map[string][]spoolEntry)}
	worker.system = queue
	devices := []printer{{Name: item.Printer}, {Name: "Backup"}}
	busy := map[string]bool{}
	check := func(jobs []spoolEntry, want string) {
		t.Helper()
		queue.jobs[item.Printer] = jobs
		next, err := worker.nextJob(t.Context(), server, devices, busy)
		if err != nil || next == nil || next.Printer != want || len(busy) != 0 {
			t.Fatalf("expected %s, got %+v, busy %v, %v", want, next, busy, err)
		}
	}
	job := spoolEntry{id: "37", title: item.title(), status: jobPrinting}
	check([]spoolEntry{job}, "Backup")
	path := strings.TrimSuffix(worker.local.lock.Name(), ".lock")
	worker.local.close()
	reopened, err := openStore(path)
	if err != nil {
		t.Fatal(err)
	}
	worker.local, server.local = reopened, reopened
	check(nil, "Backup")
	checkHeartbeat := func(fault string) {
		t.Helper()
		worker.scan(t.Context())
		printers, err := worker.advertise(t.Context(), server, testProfile())
		if err != nil || len(printers) != 1 || printers[0].Fault != fault {
			t.Fatalf("expected fault %q, got %+v, %v", fault, printers, err)
		}
	}
	checkHeartbeat("attention")
	job.description = "check tray"
	check([]spoolEntry{job}, "Backup")
	checkHeartbeat("attention")
	job.description, job.status = "", jobComplete|jobRetained
	check([]spoolEntry{job}, item.Printer)
	checkHeartbeat("")
	check(nil, item.Printer)
	if reports.Load() != 1 {
		t.Fatalf("sent %d reports for one review", reports.Load())
	}
}

func TestCrashBetweenApprovalAndReceipt(test *testing.T) {
	for _, submitted := range []bool{false, true} {
		test.Run(fmt.Sprint(submitted), func(test *testing.T) {
			received := make(chan phase, 1)
			worker, server, item := printFixture(test, func(response http.ResponseWriter, request *http.Request) {
				var message event
				json.NewDecoder(request.Body).Decode(&message)
				received <- message.State
				fmt.Fprint(response, `{"ok":true}`)
			})
			item.Printer = "Missing X Printer test queue"
			message := event{item.lease, server.device, unsubmitted, ""}
			if err := worker.local.begin(server, message, item); err != nil {
				test.Fatal(err)
			}
			run := execution{local: worker.local, server: server, lease: item.lease}
			if submitted {
				if err := run.submitting(); err != nil {
					test.Fatal(err)
				}
				if err := run.submitted("37"); err != nil {
					test.Fatal(err)
				}
			}
			if err := worker.drain(test.Context(), server, map[string]bool{item.Printer: true}); err != nil || len(received) != 0 {
				test.Fatal("sent in-progress event")
			}
			if err := worker.drain(test.Context(), server, nil); err != nil {
				test.Fatal(err)
			}
			expected := unsubmitted
			if submitted {
				expected = review
			}
			if len(received) != 1 || <-received != expected || worker.system.(*testPrinter).prints.Load() != 0 {
				test.Fatal("unsafe recovery")
			}
		})
	}
}
