package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

type pdfTransport func(*http.Request) (*http.Response, error)

func (send pdfTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	return send(req)
}

func TestPDFResumesAfterNetworkOutage(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		pdf := append(samplePDF(), make([]byte, 256<<10)...)
		const cut = 96 << 10
		server := testAPI(t, testProfile())
		online := time.Now().Add(10 * time.Second)
		calls := 0
		server.files.Transport = pdfTransport(func(req *http.Request) (*http.Response, error) {
			calls++
			w := httptest.NewRecorder()
			if calls == 1 {
				w.Header().Set("Content-Length", fmt.Sprint(len(pdf)))
				w.Write(pdf[:cut])
				return w.Result(), nil
			}
			if req.Header.Get("Range") != fmt.Sprintf("bytes=%d-", cut) {
				t.Fatal("lost the offset while offline")
			}
			if time.Now().Before(online) {
				return nil, errors.New("network unreachable")
			}
			http.ServeContent(w, req, "test.pdf", time.Time{}, bytes.NewReader(pdf))
			return w.Result(), nil
		})
		item := &job{URL: "/test.pdf", SHA256: fmt.Sprintf("%x", sha256.Sum256(pdf))}
		got, err := server.download(t.Context(), item)
		if err != nil || !bytes.Equal(got, pdf) {
			t.Fatalf("download after outage: %v, requests %d", err, calls)
		}
	})
}

func TestParallelPDFResumesInterruptedPart(t *testing.T) {
	pdf := append(samplePDF(), bytes.Repeat([]byte("test data"), partSize/4)...)
	const cut = 96 << 10
	var calls, resumes atomic.Int32
	second := make(chan struct{})
	endpoint := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Header.Get("Authorization") != "" || r.Header.Get("Accept-Encoding") != "identity" || r.URL.RawQuery != "signed=1" {
			t.Error("invalid headers or signed URL")
		}
		switch r.Header.Get("Range") {
		case fmt.Sprintf("bytes=0-%d", partSize-1):
			w.Header().Set("Content-Range", fmt.Sprintf("bytes 0-%d/%d", partSize-1, len(pdf)))
			w.Header().Set("Content-Length", fmt.Sprint(partSize))
			w.WriteHeader(http.StatusPartialContent)
			w.(http.Flusher).Flush()
			// A serial reader would deadlock waiting for the next range.
			select {
			case <-second:
				w.Write(pdf[:partSize])
			case <-r.Context().Done():
			}
			return
		case fmt.Sprintf("bytes=%d-%d", partSize, 2*partSize-1):
			close(second)
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", partSize, 2*partSize-1, len(pdf)))
			w.Header().Set("Content-Length", fmt.Sprint(partSize))
			w.WriteHeader(http.StatusPartialContent)
			w.Write(pdf[partSize : partSize+cut])
			return
		case fmt.Sprintf("bytes=%d-%d", partSize+cut, 2*partSize-1):
			resumes.Add(1)
		case fmt.Sprintf("bytes=%d-%d", 2*partSize, len(pdf)-1):
		default:
			t.Errorf("unexpected range %q", r.Header.Get("Range"))
			http.Error(w, "unexpected range", http.StatusBadRequest)
			return
		}
		http.ServeContent(w, r, "test.pdf", time.Time{}, bytes.NewReader(pdf))
	}))
	endpoint.EnableHTTP2 = true
	endpoint.StartTLS()
	defer endpoint.Close()
	profile := testProfile()
	profile.URL = endpoint.URL
	// A cloned default transport can already advertise h2 in TLS.
	previous := http.DefaultTransport
	http.DefaultTransport = endpoint.Client().Transport.(*http.Transport).Clone()
	defer func() { http.DefaultTransport = previous }()
	server := testAPI(t, profile)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	item := &job{URL: "/test.pdf?signed=1", SHA256: fmt.Sprintf("%x", sha256.Sum256(pdf))}
	got, err := server.download(ctx, item)
	if err != nil || !bytes.Equal(got, pdf) || resumes.Load() != 1 || calls.Load() != 4 {
		t.Fatalf("parallel download: %v, requests %d, resumes %d", err, calls.Load(), resumes.Load())
	}
}

func TestParallelPDFFallback(t *testing.T) {
	pdf := append(samplePDF(), make([]byte, partSize)...)
	for _, status := range []int{200, 206, 416} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			var full atomic.Int32
			endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.Header.Get("Range") {
				case "":
					full.Add(1)
				case fmt.Sprintf("bytes=0-%d", partSize-1):
				default:
					// Even a correct payload must be rejected at the wrong offset.
					w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", partSize-1, len(pdf)-2, len(pdf)))
					w.WriteHeader(status)
					w.Write(pdf[partSize:])
					return
				}
				http.ServeContent(w, r, "test.pdf", time.Time{}, bytes.NewReader(pdf))
			}))
			defer endpoint.Close()
			profile := testProfile()
			profile.URL = endpoint.URL
			server := testAPI(t, profile)
			item := &job{URL: "/test.pdf", SHA256: fmt.Sprintf("%x", sha256.Sum256(pdf))}
			got, err := server.download(t.Context(), item)
			if err != nil || !bytes.Equal(got, pdf) || full.Load() != 1 {
				t.Fatalf("fallback: %v, full requests %d", err, full.Load())
			}
		})
	}
}

func TestRejectOversizedPDFBeforeFanout(t *testing.T) {
	var calls atomic.Int32
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.Header().Set("Content-Range", fmt.Sprintf("bytes 0-%d/%d", partSize-1, maxPDF+1))
		w.Header().Set("Content-Length", fmt.Sprint(partSize))
		w.WriteHeader(http.StatusPartialContent)
	}))
	defer endpoint.Close()
	profile := testProfile()
	profile.URL = endpoint.URL
	server := testAPI(t, profile)
	_, err := server.download(t.Context(), &job{URL: "/test.pdf"})
	if !errors.Is(err, errInvalidPDF) || calls.Load() != 1 {
		t.Fatalf("oversized PDF: %v, requests %d", err, calls.Load())
	}
}

func TestCancelParallelPDF(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	var calls atomic.Int32
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 2 {
			cancel()
		} else {
			w.Header().Set("Content-Range", fmt.Sprintf("bytes 0-%d/%d", partSize-1, 2*partSize))
			w.WriteHeader(http.StatusPartialContent)
			w.(http.Flusher).Flush()
		}
		<-r.Context().Done()
	}))
	defer endpoint.Close()
	profile := testProfile()
	profile.URL = endpoint.URL
	server := testAPI(t, profile)
	if _, err := server.download(ctx, &job{URL: "/test.pdf"}); !errors.Is(err, context.Canceled) || calls.Load() != 2 {
		t.Fatalf("after cancellation: %v, requests %d", err, calls.Load())
	}
}
