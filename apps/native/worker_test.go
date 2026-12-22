package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

func testProfile() config {
	return config{"http://localhost:3000", "North", "test-only-secret", []string{"Office"}, true}
}

func (local *store) pending(server *api) (*event, error) {
	rows, err := local.pendingEvents(server)
	if len(rows) == 0 {
		return nil, err
	}
	return &rows[0].event, err
}

func testAPI(test *testing.T, profile config) *api {
	test.Helper()
	server, err := newAPI(profile)
	if err != nil {
		test.Fatal(err)
	}
	return server
}

func TestProfileProtection(t *testing.T) {
	local, err := openStore(filepath.Join(t.TempDir(), "queue.sqlite3"))
	if err != nil {
		t.Fatal(err)
	}
	defer local.close()
	profile := testProfile()
	if err := local.save(profile); err != nil {
		t.Fatal(err)
	}
	var data []byte
	if err := local.db.QueryRow("SELECT encrypted FROM profile").Scan(&data); err != nil || len(data) == 0 || bytes.Contains(data, []byte(profile.Token)) {
		t.Fatalf("unprotected or missing token: %v", err)
	}
	var restored config
	if err := local.load(&restored); err != nil || !reflect.DeepEqual(profile, restored) {
		t.Fatalf("invalid profile after decryption: %v", err)
	}
}

func TestReleaseServerBinding(test *testing.T) {
	original := releaseOrigin
	test.Cleanup(func() { releaseOrigin = original })
	test.Setenv("X_PRINTER_URL", "http://localhost:3000")
	test.Setenv("APP_URL", "https://other.example.org")
	test.Setenv("X_PRINTER_DEVICE_TOKEN", "test-token")
	releaseOrigin = "https://print.example.org/"
	profile := fromEnvironment()
	if profile.URL != releaseOrigin || profile.Token != "test-token" {
		test.Fatal("runtime settings overrode the compiled address")
	}
	for _, saved := range []string{"https://PRINT.example.org:443", "https://print.example.org/"} {
		profile.URL = saved
		profile.bindServer(releaseOrigin)
		if profile.URL != releaseOrigin || profile.Token != "test-token" {
			test.Fatal("updating the client for the same server lost its pairing")
		}
	}
	for _, saved := range []string{"http://print.example.org", "https://print.example.org:8443", "https://other.example.org", "invalid"} {
		profile = testProfile()
		profile.URL = saved
		profile.bindServer(releaseOrigin)
		if profile.URL != releaseOrigin || profile.Token != "" || profile.Enabled {
			test.Fatal("a saved pairing crossed server origins")
		}
	}
	releaseOrigin = ""
	profile = fromEnvironment()
	profile.bindServer(releaseOrigin)
	if profile.URL != "http://localhost:3000" || profile.Token != "test-token" {
		test.Fatal("development lost its configurable server")
	}
}

func TestDurableOutbox(t *testing.T) {
	path := filepath.Join(t.TempDir(), "queue.sqlite3")
	local, err := openStore(path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if local != nil {
			local.close()
		}
	}()
	if duplicate, err := openStore(path); err == nil {
		duplicate.close()
		t.Fatal("two workers opened the same SQLite file")
	}
	profile := testProfile()
	server := testAPI(t, profile)
	profile.Device = "South"
	other := testAPI(t, profile)
	message := event{lease{"1234567890ABCDEF", "first"}, server.device, retry, ""}
	if err := local.begin(server, message, &job{Printer: "Office"}); err != nil {
		t.Fatal(err)
	}
	for _, state := range []phase{retry, review, completed} {
		message.State = state
		if err := local.update(server, message); err != nil {
			t.Fatal(err)
		}
		local.close()
		local, err = openStore(path)
		if err != nil {
			t.Fatal(err)
		}
		if saved, err := local.pending(server); err != nil || saved == nil || *saved != message {
			t.Fatalf("lost %s after restart: %+v, %v", state, saved, err)
		}
		if saved, err := local.pending(other); err != nil || saved != nil {
			t.Fatal("receipt crossed device boundary")
		}
	}
	if err := local.acknowledge(server, message, "accepted"); err != nil {
		t.Fatal(err)
	}
	if saved, err := local.pending(server); err != nil || saved != nil {
		t.Fatal("acknowledged event replayed")
	}
	if err := local.begin(server, message, &job{Printer: "Office"}); err == nil {
		t.Fatal("duplicate lease accepted")
	}
	history, err := local.history()
	if err != nil || len(history) != 1 || history[0] != (record{ID: message.ID, Printer: "Office", Status: "Completed"}) {
		t.Fatalf("unexpected history %+v, %v", history, err)
	}
}

func TestSignedDownload(t *testing.T) {
	pdf := samplePDF()
	endpoint := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if request.Header.Get("Authorization") != "" {
			t.Error("device token sent with a signed request")
		}
		response.Write(pdf)
	}))
	defer endpoint.Close()
	profile := testProfile()
	profile.URL = endpoint.URL
	server := testAPI(t, profile)
	item := &job{URL: "/jobs/test.pdf?X-Amz-Signature=private", SHA256: fmt.Sprintf("%x", sha256.Sum256(pdf))}
	if received, err := server.download(t.Context(), item); err != nil || !bytes.Equal(received, pdf) {
		t.Fatalf("signed download: %v", err)
	}
	item.SHA256 = "mismatch"
	if _, err := server.download(t.Context(), item); err == nil {
		t.Fatal("invalid digest accepted")
	}
}

func TestStaleLeaseCannotPrint(t *testing.T) {
	pdf := samplePDF()
	endpoint := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if request.Method == http.MethodGet {
			response.Write(pdf)
			return
		}
		var message event
		if err := json.NewDecoder(request.Body).Decode(&message); err != nil || message.State != printing {
			t.Error("unexpected event")
		}
		response.WriteHeader(http.StatusConflict)
	}))
	defer endpoint.Close()
	profile := testProfile()
	profile.URL = endpoint.URL
	server := testAPI(t, profile)
	local, err := openStore(filepath.Join(t.TempDir(), "queue.sqlite3"))
	if err != nil {
		t.Fatal(err)
	}
	defer local.close()
	worker := &station{local: local}
	item := &job{lease: lease{"1234567890ABCDEF", "stale"}, Printer: "Office", URL: "/test.pdf",
		Settings: settings{"A4", "portrait", false, false, 1}, SHA256: fmt.Sprintf("%x", sha256.Sum256(pdf))}
	if err := worker.execute(t.Context(), server, item, []printer{{Name: "Office"}}); err != nil {
		t.Fatal(err)
	}
	var receipt string
	if err := local.db.QueryRow("SELECT receipt FROM outbox").Scan(&receipt); err != nil || receipt != "stale" {
		t.Fatal("stale lease did not stop before the Windows call")
	}
}

func TestPreApprovalFailureReplays(t *testing.T) {
	local, err := openStore(filepath.Join(t.TempDir(), "queue.sqlite3"))
	if err != nil {
		t.Fatal(err)
	}
	defer local.close()
	var acknowledged atomic.Bool
	endpoint := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if !acknowledged.Load() {
			response.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		fmt.Fprint(response, `{"ok":true}`)
	}))
	defer endpoint.Close()
	profile := testProfile()
	profile.URL = endpoint.URL
	server := testAPI(t, profile)
	worker := &station{local: local}
	item := &job{lease: lease{"1234567890ABCDEF", "attempt"}, Printer: "Other"}
	if err := worker.execute(t.Context(), server, item, []printer{{Name: "Office"}}); err == nil {
		t.Fatal("incorrect target was accepted")
	}
	if message, err := local.pending(server); err != nil || message == nil || message.State != retry {
		t.Fatal("retry event was lost")
	}
	acknowledged.Store(true)
	if err := worker.drain(t.Context(), server, nil); err != nil {
		t.Fatal(err)
	}
	if saved, err := local.pending(server); err != nil || saved != nil {
		t.Fatal("event was not acknowledged")
	}
}

func backgroundChild(parent int) *os.Process {
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil
	}
	defer windows.CloseHandle(snapshot)
	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	for err = windows.Process32First(snapshot, &entry); err == nil; err = windows.Process32Next(snapshot, &entry) {
		if entry.ParentProcessID == uint32(parent) && windows.UTF16ToString(entry.ExeFile[:]) == "x-printer.exe" {
			process, err := os.FindProcess(int(entry.ProcessID))
			if err == nil {
				return process
			}
		}
	}
	return nil
}

func TestSupervisor(t *testing.T) {
	if os.Getenv("X_PRINTER_TEST_SUPERVISOR") != "1" {
		t.Skip("requires a Windows desktop session")
	}
	root := t.TempDir()
	t.Setenv("LOCALAPPDATA", root)
	t.Setenv("X_PRINTER_DB", "")
	path := filepath.Join(root, "x-printer", stationDatabase)
	local, err := openStore(path)
	if err != nil {
		t.Fatal(err)
	}
	profile := testProfile()
	started := make(chan struct{}, 2)
	crashed := make(chan struct{}, 2)
	endpoint := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/api/device/heartbeat" {
			select {
			case started <- struct{}{}:
			default:
			}
		}
		if request.URL.Path == "/api/device/diagnostics" {
			var batch struct{ Events []incident }
			if err := json.NewDecoder(request.Body).Decode(&batch); err != nil {
				t.Error(err)
			}
			for _, entry := range batch.Events {
				if entry.Code == "crash" {
					select {
					case crashed <- struct{}{}:
					default:
					}
				}
			}
		}
		fmt.Fprint(response, `{"ok":true}`)
	}))
	defer endpoint.Close()
	profile.URL = endpoint.URL
	profile.Enabled = false
	err = local.save(profile)
	local.close()
	if err != nil {
		t.Fatal(err)
	}
	program := filepath.Join(root, "x-printer", "bin", "x-printer.exe")
	if err := os.MkdirAll(filepath.Dir(program), 0700); err != nil {
		t.Fatal(err)
	}
	build := exec.CommandContext(t.Context(), "go", "build", "-mod=readonly", "-trimpath", "-tags", "mygo_noinspector",
		"-ldflags=-H windowsgui -s -w -X main.releaseOrigin="+endpoint.URL+"/", "-o", program, ".")
	if output, err := build.CombinedOutput(); err != nil {
		t.Fatalf("building supervisor: %v\n%s", err, output)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
	defer cancel()
	supervisor := exec.CommandContext(ctx, program, "--supervise")
	supervisor.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NO_WINDOW}
	if err := supervisor.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		supervisor.Process.Kill()
		supervisor.Wait()
		if worker := backgroundChild(supervisor.Process.Pid); worker != nil {
			worker.Kill()
			worker.Wait()
		}
	}()
	await := func() *os.Process {
		t.Helper()
		select {
		case <-started:
			worker := backgroundChild(supervisor.Process.Pid)
			if worker == nil {
				t.Fatal("missing background child")
			}
			return worker
		case <-ctx.Done():
			t.Fatal("background heartbeat timed out")
			return nil
		}
	}
	child := await()
	for range 2 {
		previous := child.Pid
		if err := child.Kill(); err != nil {
			t.Fatal(err)
		}
		child.Wait()
		select {
		case <-crashed:
		case <-ctx.Done():
			t.Fatal("missing crash diagnostic")
		}
		child = await()
		if previous == child.Pid {
			t.Fatal("worker did not restart")
		}
	}
	child.Release()
}
