package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"sync/atomic"
	"testing"
	"time"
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
	test.Cleanup(server.files.CloseIdleConnections)
	test.Cleanup(server.parts.CloseIdleConnections)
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
	initial, err := local.history()
	if err != nil || len(initial) != 1 {
		t.Fatalf("missing initial history %+v, %v", initial, err)
	}
	if _, err := time.Parse(time.RFC3339Nano, initial[0].JobTime); err != nil {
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
	want := record{ID: message.ID, Printer: "Office", Status: "Completed", JobTime: initial[0].JobTime}
	if err != nil || len(history) != 1 || history[0] != want {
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

func TestResumeSignedPDF(t *testing.T) {
	pdf := samplePDF()
	cut := len(pdf) / 2
	var requests atomic.Int32
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" || r.Header.Get("Accept-Encoding") != "identity" {
			t.Error("unexpected credentials or encoding on signed download")
		}
		switch requests.Add(1) {
		case 1:
			w.Header().Set("Content-Length", fmt.Sprint(len(pdf)))
			w.Write(pdf[:cut])
		case 2:
			if r.Header.Get("Range") != fmt.Sprintf("bytes=%d-", cut) {
				t.Error("did not resume at the interrupted byte")
			}
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", cut, len(pdf)-1, len(pdf)))
			w.WriteHeader(http.StatusPartialContent)
			w.Write(pdf[cut:])
		default:
			t.Error("unexpected retry")
		}
	}))
	defer endpoint.Close()
	profile := testProfile()
	profile.URL = endpoint.URL
	server := testAPI(t, profile)
	item := &job{URL: "/test.pdf?signature=private", SHA256: fmt.Sprintf("%x", sha256.Sum256(pdf))}
	data, err := server.download(t.Context(), item)
	if err != nil || !bytes.Equal(data, pdf) || requests.Load() != 2 {
		t.Fatalf("resumed download: %v, %d requests", err, requests.Load())
	}
}

func TestRejectInvalidPDFRange(t *testing.T) {
	pdf := samplePDF()
	cut := len(pdf) / 2
	for _, tc := range []struct {
		name, header string
		body         []byte
	}{
		{"missing", "", pdf[cut:]},
		{"offset", fmt.Sprintf("bytes %d-%d/%d", cut+1, len(pdf)-1, len(pdf)), pdf[cut:]},
		{"total", fmt.Sprintf("bytes %d-%d/%d", cut, len(pdf)-1, len(pdf)+1), pdf[cut:]},
		{"length", fmt.Sprintf("bytes %d-%d/%d", cut, len(pdf)-1, len(pdf)), pdf[cut : len(pdf)-1]},
	} {
		t.Run(tc.name, func(t *testing.T) {
			endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Range", tc.header)
				w.Header().Set("Content-Length", fmt.Sprint(len(tc.body)))
				w.WriteHeader(http.StatusPartialContent)
				w.Write(tc.body)
			}))
			defer endpoint.Close()
			profile := testProfile()
			profile.URL = endpoint.URL
			server := testAPI(t, profile)
			item := &job{URL: "/test.pdf", SHA256: fmt.Sprintf("%x", sha256.Sum256(pdf))}
			partial := pdfDownload{total: int64(len(pdf))}
			partial.data.Write(pdf[:cut])
			if err := server.fetchPDF(t.Context(), item, &partial, 1); err == nil || partial.data.Len() != 0 {
				t.Fatal("invalid range accepted or retained for next request")
			}
		})
	}
}

func TestResumeFallsBackToFullDownload(t *testing.T) {
	pdf := samplePDF()
	cut := len(pdf) / 2
	for _, status := range []int{http.StatusOK, http.StatusRequestedRangeNotSatisfiable} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Range") != "" && status == http.StatusRequestedRangeNotSatisfiable {
					w.WriteHeader(status)
					return
				}
				w.Write(pdf)
			}))
			defer endpoint.Close()
			profile := testProfile()
			profile.URL = endpoint.URL
			server := testAPI(t, profile)
			item := &job{URL: "/test.pdf", SHA256: fmt.Sprintf("%x", sha256.Sum256(pdf))}
			partial := pdfDownload{total: int64(len(pdf))}
			partial.data.Write(pdf[:cut])
			err := server.fetchPDF(t.Context(), item, &partial, 1)
			if status == http.StatusRequestedRangeNotSatisfiable {
				if err == nil || partial.data.Len() != 0 {
					t.Fatal("rejected range retained for retry")
				}
				err = server.fetchPDF(t.Context(), item, &partial, 2)
			}
			if err != nil || !bytes.Equal(partial.data.Bytes(), pdf) {
				t.Fatalf("full download after range request: %v", err)
			}
		})
	}
}

func TestCancelDownloadStopsRetries(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	var calls atomic.Int32
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		cancel()
		<-r.Context().Done()
	}))
	defer endpoint.Close()
	profile := testProfile()
	profile.URL = endpoint.URL
	server := testAPI(t, profile)
	if _, err := server.download(ctx, &job{URL: "/test.pdf"}); !errors.Is(err, context.Canceled) || calls.Load() != 1 {
		t.Fatalf("download after cancellation: %v, %d requests", err, calls.Load())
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
