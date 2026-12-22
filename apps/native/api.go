package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math/rand/v2"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf16"

	"x-printer/internal/origin"

	"github.com/coder/websocket"
)

type config struct {
	URL      string   `json:"url"`
	Device   string   `json:"device"`
	Token    string   `json:"token"`
	Printers []string `json:"printers"`
	Enabled  bool     `json:"enabled"`
}

type lease struct {
	ID    string `json:"id"`
	Lease string `json:"lease"`
}

type job struct {
	lease
	Reprint              int
	Printer, URL, SHA256 string
	Settings             settings
}

type phase string

const (
	retry       phase = "retry"
	renew       phase = "renew"
	printing    phase = "printing"
	completed   phase = "completed"
	review      phase = "review"
	blocked     phase = "blocked"
	invalid     phase = "invalid"
	unsupported phase = "unsupported"
	unsubmitted phase = "unsubmitted"
	reconcile   phase = "reconcile"
)

type event struct {
	lease
	Device string `json:"deviceId"`
	State  phase  `json:"state"`
	Detail string `json:"detail,omitempty"`
}

type api struct {
	base          *url.URL
	device, auth  string
	client        http.Client
	wake          chan struct{}
	notifications chan []byte
	denied        chan struct{}
	local         *store
	mu            sync.Mutex
	heartbeatIP   net.IP
	resume        map[string]time.Time
	lastIncident  map[string]time.Time
	storageFailed atomic.Bool
}

func (profile config) endpoint() (*url.URL, error) {
	base, err := origin.Parse(profile.URL)
	if err != nil {
		return nil, errors.New("Enter a server URL without a path, such as https://print.example.org.")
	}
	device, token := strings.TrimSpace(profile.Device), strings.TrimSpace(profile.Token)
	if device == "" || len(utf16.Encode([]rune(device))) > 128 {
		return nil, errors.New("Enter a device name of up to 128 characters.")
	}
	if token == "" || strings.ContainsAny(token, "\n\r") {
		return nil, errors.New("Paste the pairing key into Device token.")
	}
	return base, nil
}

func (profile config) validate() error {
	if _, err := profile.endpoint(); err != nil {
		return err
	}
	if len(profile.Printers) == 0 {
		return errors.New("Select at least one printer.")
	}
	return nil
}

func newAPI(profile config) (*api, error) {
	base, err := profile.endpoint()
	if err != nil {
		return nil, err
	}
	return &api{
		base: base, device: strings.TrimSpace(profile.Device), auth: "Bearer " + strings.TrimSpace(profile.Token),
		client: http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
		wake:   make(chan struct{}, 1), notifications: make(chan []byte, 8),
		denied: make(chan struct{}), resume: make(map[string]time.Time), lastIncident: make(map[string]time.Time),
	}, nil
}

var errStale = errors.New("stale lease")
var errUnauthorized = errors.New("Check device name and token")
var errInvalidPDF = errors.New("invalid PDF or SHA-256 mismatch")

type responseError struct {
	status int
	after  time.Time
}

func (failure *responseError) Error() string {
	return fmt.Sprintf("HTTP %d", failure.status)
}

func responseFailure(response *http.Response) *responseError {
	value := response.Header.Get("Retry-After")
	after, _ := http.ParseTime(value)
	if seconds, err := strconv.ParseUint(value, 10, 32); err == nil {
		after = time.Now().Add(time.Duration(seconds) * time.Second)
	}
	return &responseError{response.StatusCode, after}
}

func backoff(failures int, err error) time.Duration {
	limit := time.Second << min(failures, 6)
	delay := limit/2 + rand.N(limit/2)
	var failure *responseError
	if errors.As(err, &failure) {
		delay = max(delay, time.Until(failure.after))
	}
	return delay
}

func (server *api) revoke() error {
	server.mu.Lock()
	defer server.mu.Unlock()
	select {
	case <-server.denied:
	default:
		close(server.denied)
	}
	return errUnauthorized
}

func (server *api) post(ctx context.Context, method string, body, result any) error {
	select {
	case <-server.denied:
		return errUnauthorized
	default:
	}
	server.mu.Lock()
	after := server.resume[method]
	server.mu.Unlock()
	if time.Now().Before(after) {
		return &responseError{http.StatusTooManyRequests, after}
	}
	data, err := json.Marshal(body)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, server.base.JoinPath("api/device", method).String(), bytes.NewReader(data))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", server.auth)
	req.Header.Set("Content-Type", "application/json")
	response, err := server.client.Do(req)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusUnauthorized {
		return server.revoke()
	}
	if method == "event" && response.StatusCode == http.StatusConflict {
		return errStale
	}
	if response.StatusCode != http.StatusOK {
		failure := responseFailure(response)
		if failure.after.After(time.Now()) {
			server.mu.Lock()
			server.resume[method] = failure.after
			server.mu.Unlock()
		}
		return failure
	}
	var reply struct{ OK bool }
	if result == nil {
		result = &reply
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(result); err != nil {
		return err
	}
	if method != "claim" && !reply.OK {
		return errors.New("request declined")
	}
	return nil
}

func (server *api) heartbeat(ctx context.Context, enabled bool, printers []printer) error {
	if printers == nil {
		printers = []printer{}
	}
	ctx = httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		GotConn: func(info httptrace.GotConnInfo) {
			if address, ok := info.Conn.LocalAddr().(*net.TCPAddr); ok {
				server.mu.Lock()
				server.heartbeatIP = address.IP
				server.mu.Unlock()
			}
		},
	})
	return server.post(ctx, "heartbeat", map[string]any{"deviceId": server.device, "enabled": enabled, "printers": printers}, nil)
}

func (server *api) claim(ctx context.Context, printers []string) (*job, error) {
	var reply struct{ Job *job }
	err := server.post(ctx, "claim", map[string]any{"deviceId": server.device, "printers": printers}, &reply)
	return reply.Job, err
}

func (server *api) report(ctx context.Context, message event) error {
	if err := server.post(ctx, "event", message, nil); err != nil {
		return err
	}
	switch message.State {
	case retry, review, completed:
		payload, _ := json.Marshal(message)
		select {
		case server.notifications <- payload:
		default:
		}
	}
	return nil
}

func (server *api) download(ctx context.Context, item *job) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 110*time.Second)
	defer cancel()
	for attempt := 0; ; attempt++ {
		pdf, err := server.fetchPDF(ctx, item)
		if err == nil || attempt >= 2 || errors.Is(err, errInvalidPDF) || errors.Is(err, errUnauthorized) {
			return pdf, err
		}
		var failure *responseError
		if errors.As(err, &failure) && failure.status < 500 && failure.status != 429 {
			return nil, err
		}
		server.note("download", item.ID, err)
		select {
		case <-time.After(backoff(attempt, err)):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

func (server *api) fetchPDF(ctx context.Context, item *job) ([]byte, error) {
	const maxPDF = 30 << 20
	address, err := server.base.Parse(item.URL)
	if err != nil || address.User != nil || address.Host == "" || (address.Scheme != "https" && (address.Scheme != "http" || server.base.Scheme == "https")) {
		return nil, errors.New("invalid PDF URL")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, address.String(), nil)
	if err != nil {
		return nil, errors.New("invalid download request")
	}
	if address.Scheme == server.base.Scheme && address.Host == server.base.Host && address.RawQuery == "" {
		req.Header.Set("Authorization", server.auth)
	}
	response, err := server.client.Do(req)
	if err != nil {
		return nil, errors.New("PDF download failed")
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusUnauthorized && req.Header.Get("Authorization") != "" {
		return nil, server.revoke()
	}
	if response.StatusCode != http.StatusOK {
		return nil, responseFailure(response)
	}
	pdf, err := io.ReadAll(io.LimitReader(response.Body, maxPDF+1))
	if err != nil {
		return nil, errors.New("PDF download interrupted")
	}
	if len(pdf) > maxPDF || !bytes.HasPrefix(pdf, []byte("%PDF-")) || !strings.EqualFold(fmt.Sprintf("%x", sha256.Sum256(pdf)), item.SHA256) {
		return nil, errInvalidPDF
	}
	return pdf, nil
}

func (server *api) signal() {
	select {
	case server.wake <- struct{}{}:
	default:
	}
}

func (server *api) listen(ctx context.Context) {
	failures := 0
	for ctx.Err() == nil {
		started := time.Now()
		err := server.socket(ctx)
		if ctx.Err() != nil || errors.Is(err, errUnauthorized) {
			return
		}
		if time.Since(started) > time.Minute {
			failures = 0
		}
		server.note("websocket", "", err)
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff(failures, err)):
		}
		failures++
	}
}

func (server *api) socket(ctx context.Context) error {
	address := server.base.JoinPath("api/device/ws")
	address.Scheme = "ws" + strings.TrimPrefix(address.Scheme, "http")
	dial, cancel := context.WithTimeout(ctx, 8*time.Second)
	socket, response, err := websocket.Dial(dial, address.String(), &websocket.DialOptions{
		HTTPClient: &server.client, HTTPHeader: http.Header{"Authorization": {server.auth}},
	})
	cancel()
	if err != nil {
		if response != nil {
			if response.StatusCode == 401 {
				return server.revoke()
			}
			return responseFailure(response)
		}
		return err
	}
	log.Print("WebSocket connected")
	defer socket.CloseNow()
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	go func() {
		defer stop()
		for {
			kind, payload, err := socket.Read(ctx)
			if err != nil {
				return
			}
			if kind == websocket.MessageText && string(payload) == "wake" {
				server.signal()
			}
		}
	}()
	timer := time.NewTicker(20 * time.Second)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case payload := <-server.notifications:
			write, cancel := context.WithTimeout(ctx, 3*time.Second)
			err = socket.Write(write, websocket.MessageText, payload)
			cancel()
		case <-timer.C:
			ping, cancel := context.WithTimeout(ctx, 5*time.Second)
			err = socket.Ping(ping)
			cancel()
		}
		if err != nil {
			return err
		}
	}
}
