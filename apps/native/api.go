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
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode/utf16"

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
	Printer, URL, SHA256 string
	Settings             settings
}

type phase string

const (
	retry     phase = "retry"
	renew     phase = "renew"
	printing  phase = "printing"
	completed phase = "completed"
	review    phase = "review"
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
}

func (profile config) endpoint() (*url.URL, error) {
	base, err := url.Parse(strings.TrimSpace(profile.URL))
	if err != nil || (base.Scheme != "http" && base.Scheme != "https") || base.Hostname() == "" ||
		base.User != nil || (base.Path != "/" && base.Path != "") || base.RawQuery != "" || base.Fragment != "" || base.ForceQuery {
		return nil, errors.New("enter the server origin, including http:// or https://")
	}
	base.Path = "/"
	base.Host = strings.ToLower(base.Host)
	if (base.Scheme == "https" && base.Port() == "443") || (base.Scheme == "http" && base.Port() == "80") {
		base.Host = strings.TrimSuffix(base.Host, ":"+base.Port())
	}
	device, token := strings.TrimSpace(profile.Device), strings.TrimSpace(profile.Token)
	if device == "" || len(utf16.Encode([]rune(device))) > 128 || token == "" || strings.ContainsAny(token, "\n\r") {
		return nil, errors.New("invalid device name or token")
	}
	return base, nil
}

func (profile config) validate() error {
	if _, err := profile.endpoint(); err != nil {
		return errors.New("Check connection settings")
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
	}, nil
}

var errStale = errors.New("stale lease")
var errUnauthorized = errors.New("Check device name and token")

func (server *api) post(ctx context.Context, method string, body, result any) error {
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
		return errUnauthorized
	}
	if method == "event" && response.StatusCode == http.StatusConflict {
		return errStale
	}
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("%s HTTP %d", method, response.StatusCode)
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
	return server.post(ctx, "heartbeat", map[string]any{"deviceId": server.device, "enabled": enabled, "printers": printers}, nil)
}

func (server *api) claim(ctx context.Context) (*job, error) {
	var reply struct{ Job *job }
	err := server.post(ctx, "claim", map[string]string{"deviceId": server.device}, &reply)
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
	const maxPDF = 30 << 20
	address, err := server.base.Parse(item.URL)
	if err != nil || address.User != nil || address.Host == "" || (address.Scheme != "https" && (address.Scheme != "http" || server.base.Scheme == "https")) {
		return nil, errors.New("invalid PDF URL")
	}
	ctx, cancel := context.WithTimeout(ctx, 110*time.Second)
	defer cancel()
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
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("PDF HTTP %d", response.StatusCode)
	}
	pdf, err := io.ReadAll(io.LimitReader(response.Body, maxPDF+1))
	if err != nil || len(pdf) > maxPDF || !bytes.HasPrefix(pdf, []byte("%PDF-")) {
		return nil, errors.New("invalid PDF or size exceeds 30 MiB")
	}
	if !strings.EqualFold(fmt.Sprintf("%x", sha256.Sum256(pdf)), item.SHA256) {
		return nil, errors.New("PDF SHA-256 mismatch")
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
	for ctx.Err() == nil {
		server.socket(ctx)
		select {
		case <-ctx.Done():
			return
		case <-time.After(3 * time.Second):
		}
	}
}

func (server *api) socket(ctx context.Context) {
	address := server.base.JoinPath("api/device/ws")
	address.Scheme = "ws" + strings.TrimPrefix(address.Scheme, "http")
	dial, cancel := context.WithTimeout(ctx, 8*time.Second)
	socket, _, err := websocket.Dial(dial, address.String(), &websocket.DialOptions{
		HTTPClient: &server.client, HTTPHeader: http.Header{"Authorization": {server.auth}},
	})
	cancel()
	if err != nil {
		return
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
			return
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
			return
		}
	}
}
