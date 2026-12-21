package main

import (
	"context"
	"crypto/tls"
	"errors"
	"log"
	"net"
	"slices"
	"sync"
	"time"

	"github.com/timzifer/goprint"
	"golang.org/x/sys/windows"
)

type notice struct {
	key, job, detail string
}

func (info notice) format(label string) string {
	if info.job != "" {
		label = info.job + " · " + label
	}
	if info.detail != "" {
		label += " · " + info.detail
	}
	return label
}

type connectionState uint8

const (
	unconfigured connectionState = iota
	connecting
	disconnected
	unauthorized
	connected
)

type connection struct {
	state    connectionState
	printers int
	hint     string
}

func connectionHint(err error) string {
	var dns *net.DNSError
	var certificate *tls.CertificateVerificationError
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "The server took too long to respond. Check your network connection."
	case errors.As(err, &dns):
		return "The server name could not be resolved. Check your network and DNS settings."
	case errors.As(err, &certificate):
		return "The server certificate could not be verified. Check the system clock or contact your administrator."
	case errors.Is(err, windows.WSAECONNREFUSED):
		return "The server refused the connection. Check that the print service is running."
	default:
		return "Check your network connection. If the problem persists, contact your administrator."
	}
}

func (link connection) canToggle() bool {
	return link.state != unconfigured && link.state != unauthorized
}

type status struct {
	Connection      connection
	Activity        notice
	Warning         string
	DiscoveryFailed bool
	HistoryFailed   bool
	History         []record
	Printers        []printer
}

type printBackend interface {
	discover(context.Context) ([]printer, error)
	print(context.Context, string, []byte, goprint.Settings) error
}

type station struct {
	local      *store
	system     printBackend
	mu         sync.Mutex
	state      status
	discovered time.Time
	changed    chan struct{}
	stop       context.CancelFunc
	done       chan struct{}
}

func (station *station) update(change func(*status)) {
	station.mu.Lock()
	defer station.mu.Unlock()
	change(&station.state)
	select {
	case station.changed <- struct{}{}:
	default:
	}
}

func (station *station) snapshot() status {
	station.mu.Lock()
	defer station.mu.Unlock()
	return station.state
}

func (station *station) activity(message notice) {
	log.Print(message.format(message.key))
	station.update(func(state *status) { state.Activity = message })
}

func (station *station) history(progress string) {
	rows, err := station.local.history()
	if err != nil {
		log.Printf("Loading job history: %v", err)
		station.update(func(state *status) { state.HistoryFailed = true })
		return
	}
	if progress != "" && len(rows) > 0 {
		rows[0].Status, rows[0].Detail = progress, ""
	}
	station.update(func(state *status) {
		state.HistoryFailed = false
		state.History = rows
	})
}

func (station *station) scan(ctx context.Context) {
	devices, err := station.system.discover(ctx)
	station.update(func(state *status) {
		state.Printers = devices
		station.discovered = time.Now()
		if err != nil && !state.DiscoveryFailed {
			log.Printf("Printer discovery failed: %v", err)
		}
		state.DiscoveryFailed = err != nil
	})
}

func (station *station) monitor(ctx context.Context) {
	for ctx.Err() == nil {
		station.scan(ctx)
		select {
		case <-ctx.Done():
			return
		case <-time.After(15 * time.Second):
		}
	}
}

func (station *station) selected(profile config) []printer {
	station.mu.Lock()
	defer station.mu.Unlock()
	if time.Since(station.discovered) > 30*time.Second {
		return nil
	}
	var devices []printer
	for _, device := range station.state.Printers {
		if slices.Contains(profile.Printers, device.Name) {
			devices = append(devices, device)
		}
	}
	return devices
}

func (station *station) drain(ctx context.Context, server *api) error {
	for {
		message, err := station.local.pending(server)
		if err != nil || message == nil {
			return err
		}
		receipt := "accepted"
		if err := server.report(ctx, *message); errors.Is(err, errStale) {
			receipt = "stale"
		} else if err != nil {
			return err
		}
		if err := station.local.acknowledge(server, *message, receipt); err != nil {
			return err
		}
		log.Printf("%s · %s · %s", message.ID, message.State, receipt)
		station.update(func(state *status) { state.Activity = notice{} })
		station.history("")
	}
}

func keepLease(ctx context.Context, server *api, message event, stop context.CancelFunc) {
	message.State, message.Detail = renew, ""
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	last := time.Now()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if err := server.report(ctx, message); err != nil {
				if errors.Is(err, errStale) || errors.Is(err, errUnauthorized) || time.Since(last) >= 45*time.Second {
					stop()
					return
				}
				log.Printf("Lease renewal failed: %v", err)
			} else {
				last = time.Now()
			}
		}
	}
}

func prepare(ctx context.Context, server *api, item *job, devices []printer) (goprint.Settings, []byte, error) {
	for _, device := range devices {
		if item.Printer == device.Name {
			plan, err := printPlan(device, item.Settings)
			if err != nil {
				return plan, nil, err
			}
			pdf, err := server.download(ctx, item)
			return plan, pdf, err
		}
	}
	return goprint.Settings{}, nil, errors.New("requested printer is unavailable")
}

func (station *station) execute(ctx context.Context, server *api, item *job, devices []printer) error {
	message := event{item.lease, server.device, retry, "Interrupted before printing"}
	if err := station.local.begin(server, message, item.Printer); err != nil {
		return err
	}
	defer station.history("")
	station.history("Downloading")
	station.activity(notice{key: "Verifying PDF", job: item.ID})
	work, stop := context.WithTimeout(context.Background(), 8*time.Minute)
	defer stop()
	go keepLease(work, server, message, stop)
	download, cancel := context.WithCancel(work)
	unsubscribe := context.AfterFunc(ctx, cancel)
	plan, pdf, err := prepare(download, server, item, devices)
	unsubscribe()
	cancel()
	if err == nil && (ctx.Err() != nil || work.Err() != nil) {
		err = errors.New("station stopped or lease expired")
	}
	if err == nil {
		message.State, message.Detail = review, "Interrupted while requesting approval or submitting to Windows"
		if err := station.local.update(server, message); err != nil {
			return err
		}
		station.history("Waiting for approval")
		started := time.Now()
		err = server.report(work, event{lease: item.lease, Device: server.device, State: printing})
		if errors.Is(err, errStale) {
			return station.local.acknowledge(server, message, "stale")
		}
		if err == nil && (time.Since(started) >= 45*time.Second || ctx.Err() != nil || work.Err() != nil) {
			err = errors.New("printing approval no longer valid")
		}
		if err == nil {
			station.history("Printing")
			station.activity(notice{key: "Printing", job: item.ID, detail: item.Printer})
			printCtx, finish := context.WithTimeout(work, 5*time.Minute)
			err = station.system.print(printCtx, item.ID, pdf, plan)
			finish()
		}
	}
	stop()
	if err != nil {
		detail := []rune(err.Error())
		message.Detail = string(detail[:min(len(detail), 900)])
	} else {
		message.State, message.Detail = completed, ""
	}
	if saveErr := station.local.update(server, message); saveErr != nil {
		return saveErr
	}
	if reportErr := station.drain(context.Background(), server); reportErr != nil {
		return reportErr
	}
	return err
}

func (station *station) pull(ctx context.Context, server *api, devices []printer) error {
	if err := station.drain(ctx, server); err != nil {
		return err
	}
	if len(devices) == 0 || ctx.Err() != nil {
		return nil
	}
	item, err := server.claim(ctx)
	if err != nil || item == nil {
		return err
	}
	return station.execute(ctx, server, item, devices)
}

func (station *station) advertise(ctx context.Context, server *api, profile config) ([]printer, error) {
	devices := station.selected(profile)
	enabled := profile.Enabled && len(devices) != 0
	err := server.heartbeat(ctx, enabled, devices)
	station.update(func(state *status) {
		if ctx.Err() != nil {
			return
		}
		switch {
		case errors.Is(err, errUnauthorized):
			state.Connection = connection{state: unauthorized}
		case err != nil:
			hint := connectionHint(err)
			if state.Connection.hint != hint {
				log.Printf("Heartbeat failed: %v", err)
			}
			state.Connection = connection{state: disconnected, hint: hint}
		default:
			state.Connection = connection{state: connected, printers: len(devices)}
		}
	})
	if err != nil || !enabled {
		return nil, err
	}
	return devices, nil
}

func (station *station) session(ctx context.Context, profile config, once bool) error {
	server, err := newAPI(profile)
	if err != nil {
		return err
	}
	defer server.client.CloseIdleConnections()
	devices, err := station.advertise(ctx, server, profile)
	if errors.Is(err, errUnauthorized) {
		return err
	}
	defer server.heartbeat(context.Background(), false, nil)
	if once {
		if err != nil {
			return err
		}
		if err := station.pull(ctx, server, devices); err != nil {
			return err
		}
		if len(devices) == 0 {
			return errors.New("no matching silent printer available")
		}
		return nil
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	go server.listen(ctx)
	heartbeat := time.NewTicker(10 * time.Second)
	poll := time.NewTicker(5 * time.Second)
	defer heartbeat.Stop()
	defer poll.Stop()
	server.signal()
	var running chan error
	var next time.Time
	failures := 0
	for {
		select {
		case <-ctx.Done():
			if running != nil {
				<-running
			}
			return nil
		case <-heartbeat.C:
			devices, err = station.advertise(ctx, server, profile)
			if errors.Is(err, errUnauthorized) {
				cancel()
				if running != nil {
					<-running
				}
				return err
			}
			server.signal()
		case <-poll.C:
			server.signal()
		case <-server.wake:
			if running == nil && time.Now().After(next) && ctx.Err() == nil {
				running = make(chan error, 1)
				go func(done chan error, ready []printer) {
					done <- station.pull(ctx, server, ready)
				}(running, devices)
			}
		case err := <-running:
			running = nil
			if ctx.Err() != nil {
				return nil
			}
			if errors.Is(err, errUnauthorized) {
				station.update(func(state *status) {
					state.Connection = connection{state: unauthorized}
					state.Activity = notice{}
				})
				return err
			}
			if err != nil {
				failures = min(5, failures+1)
				next = time.Now().Add(time.Second << failures)
				log.Printf("Processing the print queue: %v", err)
				station.update(func(state *status) { state.Activity = notice{key: "Queue error"} })
			} else {
				if failures > 0 {
					station.update(func(state *status) { state.Activity = notice{} })
				}
				failures = 0
			}
		}
	}
}

func (station *station) restart(profile config) {
	if station.stop != nil {
		station.stop()
	}
	configured := profile.validate() == nil
	station.update(func(state *status) {
		state.Connection = connection{state: unconfigured}
		if configured {
			state.Connection = connection{state: connecting}
		}
		state.Warning, state.Activity = "", notice{}
	})
	ctx, cancel := context.WithCancel(context.Background())
	previous := station.done
	done := make(chan struct{})
	station.stop, station.done = cancel, done
	go func() {
		defer close(done)
		if previous != nil {
			<-previous
		}
		if configured && ctx.Err() == nil {
			if err := station.session(ctx, profile, false); err != nil {
				log.Print(err)
			}
		}
	}()
}
