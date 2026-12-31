package main

import (
	"context"
	"crypto/tls"
	"errors"
	"log"
	"maps"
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
	faults   map[string]string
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
	discoveryErr    error
	HistoryFailed   bool
	StorageFailed   bool
	History         []record
	Printers        []printer
}

type printBackend interface {
	discover(context.Context) ([]printer, error)
	print(context.Context, string, []byte, goprint.Settings, *execution) error
	spoolJobs(string) []spoolEntry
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

func (station *station) history(id, progress string) {
	rows, err := station.local.history()
	if err != nil {
		log.Printf("Loading job history: %v", err)
		station.update(func(state *status) { state.HistoryFailed = true })
		return
	}
	if progress != "" {
		for index := range rows {
			if rows[index].ID == id {
				rows[index].Status, rows[index].Detail = progress, ""
				break
			}
		}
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
		state.discoveryErr = err
	})
}

func (station *station) monitor(ctx context.Context) {
	station.scan(ctx)
	station.monitorAfterScan(ctx)
}

func (station *station) monitorAfterScan(ctx context.Context) {
	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
			return
		case <-time.After(15 * time.Second):
			station.scan(ctx)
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

func (station *station) deliver(ctx context.Context, server *api, message event) error {
	receipt := "accepted"
	if err := server.report(ctx, message); errors.Is(err, errStale) {
		receipt = "stale"
	} else if err != nil {
		server.note("report", message.ID, err)
		return err
	}
	if err := station.local.acknowledge(server, message, receipt); err != nil {
		server.note("storage", message.ID, err)
		return err
	}
	log.Printf("%s · %s · %s", message.ID, message.State, receipt)
	station.update(func(state *status) { state.Activity = notice{} })
	station.history("", "")
	return nil
}

func (entry watchedSpool) blocker(jobs []spoolEntry) (queueBlock, bool) {
	if jobs == nil {
		return queueBlock{watch: entry, unreadable: true}, true
	}
	for _, job := range jobs {
		if job.id != entry.spoolID || (job.title != "" && job.title != entry.title()) {
			continue
		}
		if !job.released() {
			return queueBlock{watch: entry, job: job}, true
		}
	}
	return queueBlock{}, false
}

func (station *station) spoolSnapshot() func(string) []spoolEntry {
	snapshots := make(map[string][]spoolEntry)
	return func(printer string) []spoolEntry {
		if _, ok := snapshots[printer]; !ok && station.system != nil {
			snapshots[printer] = station.system.spoolJobs(printer)
		}
		return snapshots[printer]
	}
}

func (station *station) drain(ctx context.Context, server *api, unavailable map[string]bool) error {
	pending, err := station.local.pendingEvents(server)
	if err != nil {
		server.note("storage", "", err)
		return err
	}
	jobs := station.spoolSnapshot()
	for _, entry := range pending {
		if unavailable[entry.printer] {
			continue
		}
		if entry.state == "submitting" || entry.state == "submitted" {
			match, state := entry.match(jobs(entry.printer))
			if match.id != "" && entry.spoolID == "" {
				run := execution{local: station.local, server: server, lease: entry.lease}
				if err := run.submitted(match.id); err != nil {
					return err
				}
				if entry.submittedAt == "" {
					entry.submittedAt = timestamp()
				}
			}
			if state == printing {
				started, parseErr := time.Parse(time.RFC3339Nano, entry.submittedAt)
				if parseErr == nil && time.Since(started) >= 0 && time.Since(started) < 5*time.Minute {
					if unavailable != nil {
						unavailable[entry.printer] = true
					}
					continue
				}
				state = review
			}
			entry.State, entry.Detail = state, ""
			if state == review {
				entry.Detail = "reconciliation"
				detail := "No unique Windows job matched the interrupted execution"
				if match.id != "" {
					detail = "After interruption: " + (spoolWatch{}).diagnostic(time.Now(), match, "unknown")
				}
				server.note("reconciliation", entry.ID, errors.New(detail))
			}
			if err := station.local.update(server, entry.event); err != nil {
				server.note("storage", entry.ID, err)
				return err
			}
		}
		if err := station.deliver(ctx, server, entry.event); err != nil {
			return err
		}
	}
	if unavailable == nil {
		return nil
	}
	blocked, err := station.checkWatches(server, unavailable, jobs)
	if err != nil {
		return err
	}
	server.mu.Lock()
	server.spoolBlocked = blocked
	server.mu.Unlock()
	station.processRemoval(ctx, server, blocked)
	return nil
}

func (station *station) checkWatches(server *api, unavailable map[string]bool, jobs func(string) []spoolEntry) (map[string]queueBlock, error) {
	watched, err := station.local.watchedSpools(server)
	if err != nil {
		server.note("storage", "", err)
		return nil, err
	}
	blocked := make(map[string]queueBlock)
	for _, entry := range watched {
		if unavailable[entry.printer] {
			continue
		}
		if block, found := entry.blocker(jobs(entry.printer)); found {
			blocked[entry.printer] = block
			unavailable[entry.printer] = true
		} else if err := station.local.clearWatch(server, entry); err != nil {
			server.note("storage", entry.ID, err)
			return nil, err
		}
	}
	return blocked, nil
}

func keepLease(ctx context.Context, server *api, ticket lease, stop context.CancelFunc) {
	message := event{lease: ticket, Device: server.device, State: renew}
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	expires := time.AfterFunc(45*time.Second, stop)
	defer expires.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if err := server.report(ctx, message); err != nil {
				if ctx.Err() != nil {
					return
				}
				server.note("lease", message.ID, err)
				if errors.Is(err, errStale) || errors.Is(err, errUnauthorized) {
					stop()
					return
				}
				log.Printf("Lease renewal failed: %v", err)
			} else {
				expires.Reset(45 * time.Second)
			}
		}
	}
}

func prepare(ctx context.Context, server *api, item *job, devices []printer) (goprint.Settings, []byte, error) {
	for _, device := range devices {
		if item.Printer == device.Name {
			if device.Fault != "" {
				return goprint.Settings{}, nil, printerFault(device.Fault)
			}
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
	prior, err := station.local.executed(server, item)
	if err != nil {
		server.note("storage", item.ID, err)
		return err
	}
	if prior {
		message.State, message.Detail = reconcile, "reconciliation"
		server.note("reconciliation", item.ID, nil)
	}
	if err := station.local.begin(server, message, item); err != nil {
		server.note("storage", item.ID, err)
		return err
	}
	if prior {
		return station.deliver(ctx, server, message)
	}
	defer station.history("", "")
	station.history(item.ID, "Downloading")
	station.activity(notice{key: "Verifying PDF", job: item.ID})
	work, stop := context.WithTimeout(ctx, 8*time.Minute)
	var renewing sync.WaitGroup
	renewing.Go(func() { keepLease(work, server, item.lease, stop) })
	defer renewing.Wait()
	defer stop()
	plan, pdf, err := prepare(work, server, item, devices)
	run := execution{local: station.local, server: server, lease: item.lease, reprint: item.Reprint}
	stage := "download"
	if err == nil && (ctx.Err() != nil || work.Err() != nil) {
		err = errors.New("station stopped or lease expired")
	}
	if err == nil {
		stage = "approval"
		message.State, message.Detail = unsubmitted, "Interrupted before Windows submission"
		if err := station.local.update(server, message); err != nil {
			server.note("storage", item.ID, err)
			return err
		}
		station.history(item.ID, "Waiting for approval")
		started := time.Now()
		err = server.report(work, event{lease: item.lease, Device: server.device, State: printing})
		if errors.Is(err, errStale) {
			if err := station.local.acknowledge(server, message, "stale"); err != nil {
				server.note("storage", item.ID, err)
				return err
			}
			return nil
		}
		if err == nil && (time.Since(started) >= 45*time.Second || ctx.Err() != nil || work.Err() != nil) {
			err = errors.New("printing approval no longer valid")
		}
		if err == nil && server.storageFailed.Load() {
			err = errors.New("local storage unavailable")
		}
		if err == nil {
			if err := run.submitting(); err != nil {
				if errors.Is(err, errAlreadyExecuted) {
					message.State, message.Detail = review, "reconciliation"
					server.note("reconciliation", item.ID, nil)
					return station.deliver(ctx, server, message)
				}
				server.note("storage", item.ID, err)
				return err
			}
			stage = "printing"
			message.State = review
			station.history(item.ID, "Printing")
			station.activity(notice{key: "Printing", job: item.ID, detail: item.Printer})
			printCtx, finish := context.WithTimeout(work, 5*time.Minute)
			err = station.system.print(printCtx, item.ID, pdf, plan, &run)
			finish()
		}
	}
	stop()
	if err != nil {
		var fault printerFault
		switch {
		case run.handedOff:
			// Windows may already have printed some pages, even for a recoverable printer fault.
			message.State, message.Detail = review, "reconciliation"
			server.note("reconciliation", item.ID, err)
		case errors.As(err, &fault):
			message.State, message.Detail = blocked, string(fault)
		case errors.Is(err, errInvalidPDF):
			message.State, message.Detail = invalid, "invalid_pdf"
			server.note("invalid_pdf", item.ID, err)
		case errors.Is(err, errUnsupportedSettings):
			message.State, message.Detail = unsupported, "capability"
			server.note("printing", item.ID, err)
		case errors.Is(err, errPDFiumPreparation):
			message.State, message.Detail = unsubmitted, "printing"
			server.note("printing", item.ID, err)
		default:
			message.Detail = stage
			server.note(stage, item.ID, err)
		}
	} else {
		message.State, message.Detail = completed, ""
	}
	if saveErr := station.local.update(server, message); saveErr != nil {
		server.note("storage", item.ID, saveErr)
		return saveErr
	}
	if reportErr := station.deliver(context.Background(), server, message); reportErr != nil {
		return reportErr
	}
	return err
}

func (station *station) nextJob(ctx context.Context, server *api, devices []printer, busy map[string]bool) (*job, error) {
	unavailable := make(map[string]bool, len(busy))
	maps.Copy(unavailable, busy)
	if err := station.drain(ctx, server, unavailable); err != nil {
		return nil, err
	}
	if server.storageFailed.Load() {
		return nil, errors.New("local storage unavailable")
	}
	var eligible []string
	for _, device := range devices {
		if !unavailable[device.Name] && device.Fault == "" {
			eligible = append(eligible, device.Name)
		}
	}
	if len(eligible) == 0 || ctx.Err() != nil {
		return nil, nil
	}
	item, err := server.claim(ctx, eligible)
	if err != nil {
		server.note("claim", "", err)
		return nil, err
	}
	if item != nil && !slices.Contains(eligible, item.Printer) {
		return nil, errors.New("unexpected printer assignment")
	}
	return item, nil
}

func (station *station) advertise(ctx context.Context, server *api, profile config) ([]printer, error) {
	devices := station.selected(profile)
	var faults map[string]string
	server.mu.Lock()
	for i, device := range devices {
		if block, blocked := server.spoolBlocked[device.Name]; blocked {
			if device.Fault == "" {
				devices[i].Fault = "attention"
			}
			var state windowsState
			if device.Windows != nil {
				state = *device.Windows
			}
			state.Unreadable = state.Unreadable || block.unreadable
			// A different Windows job may be ahead of the watched job.
			held := block.report()
			if state.Blocker == nil || (held != nil && state.Blocker.ID == held.ID) {
				state.Blocker = held
				if state.Unreadable && held != nil {
					held.Ref = ""
				}
			}
			devices[i].Windows = &state
		}
		if devices[i].Fault == "" {
			devices[i].Windows = nil
		} else {
			if faults == nil {
				faults = make(map[string]string)
			}
			faults[device.Name] = devices[i].Fault
		}
	}
	server.mu.Unlock()
	enabled := profile.Enabled && len(devices) != 0 && !server.storageFailed.Load()
	err := server.heartbeat(ctx, enabled, devices)
	if discoveryErr := station.snapshot().discoveryErr; discoveryErr != nil {
		server.note("discovery", "", discoveryErr)
	}
	if err != nil && ctx.Err() == nil {
		server.note("heartbeat", "", err)
	}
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
			if state.Activity.key == "Queue error" && state.Connection.faults[state.Activity.detail] != "" {
				for _, device := range devices {
					if device.Name == state.Activity.detail && device.Fault == "" {
						state.Activity = notice{}
						break
					}
				}
			}
			state.Connection = connection{state: connected, printers: len(devices), faults: faults}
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
	defer server.files.CloseIdleConnections()
	defer server.parts.CloseIdleConnections()
	if err := server.startSession(station.local); err != nil {
		station.update(func(state *status) { state.StorageFailed = true })
		return err
	}
	defer server.endSession()
	// Restore outstanding holds before advertising availability after a restart.
	server.spoolBlocked, err = station.checkWatches(server, make(map[string]bool), station.spoolSnapshot())
	if err != nil {
		station.update(func(state *status) { state.StorageFailed = true })
		return err
	}
	devices, err := station.advertise(ctx, server, profile)
	if errors.Is(err, errUnauthorized) {
		return err
	}
	defer func() {
		if !errors.Is(err, errUnauthorized) {
			_ = server.heartbeat(context.Background(), false, nil)
		}
	}()
	if once {
		if err != nil {
			return err
		}
		defer server.flushIncidents(context.Background())
		item, err := station.nextJob(ctx, server, devices, nil)
		if err != nil {
			return err
		}
		if item != nil {
			return station.execute(ctx, server, item, devices)
		}
		if len(devices) == 0 {
			return errors.New("no matching silent printer available")
		}
		return nil
	}
	ctx, cancel := context.WithCancel(ctx)
	var workers sync.WaitGroup
	defer workers.Wait()
	defer cancel()
	workers.Go(func() { server.listen(ctx) })
	workers.Go(func() { server.diagnostics(ctx) })
	workers.Go(func() { station.process(ctx, server, profile) })
	heartbeat := time.NewTimer(10 * time.Second)
	defer heartbeat.Stop()
	server.signal()
	failures := 0
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-server.denied:
			station.update(func(state *status) {
				state.Connection = connection{state: unauthorized}
				state.Activity = notice{}
			})
			return errUnauthorized
		case <-heartbeat.C:
			_, err = station.advertise(ctx, server, profile)
			delay := 10 * time.Second
			if err != nil {
				failures++
				delay = backoff(failures, err)
			} else {
				failures = 0
			}
			heartbeat.Reset(delay)
			server.signal()
		}
	}
}

func (station *station) process(ctx context.Context, server *api, profile config) {
	type outcome struct {
		printer string
		err     error
	}
	done := make(chan outcome, 128)
	busy := make(map[string]bool)
	retryAt := make(map[string]time.Time)
	printerFailures := make(map[string]int)
	var workers sync.WaitGroup
	defer workers.Wait()
	poll := time.NewTicker(5 * time.Second)
	defer poll.Stop()
	var next time.Time
	failures := 0
	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
			return
		case <-poll.C:
			server.signal()
		case result := <-done:
			delete(busy, result.printer)
			if server.storageFailed.Load() {
				station.update(func(state *status) { state.StorageFailed = true })
			}
			if result.err != nil {
				printerFailures[result.printer]++
				retryAt[result.printer] = time.Now().Add(backoff(printerFailures[result.printer], result.err))
				log.Printf("Job processing: %v", result.err)
				station.update(func(state *status) { state.Activity = notice{key: "Queue error", detail: result.printer} })
			} else {
				delete(printerFailures, result.printer)
				delete(retryAt, result.printer)
			}
			server.signal()
		case <-server.wake:
			if time.Now().Before(next) || station.snapshot().Connection.state != connected {
				continue
			}
			var devices []printer
			if profile.Enabled {
				devices = station.selected(profile)
				devices = slices.DeleteFunc(devices, func(device printer) bool {
					return time.Now().Before(retryAt[device.Name])
				})
			}
			guard, err := station.local.lockJobs(false)
			if errors.Is(err, windows.ERROR_LOCK_VIOLATION) {
				continue
			}
			var item *job
			if err == nil {
				item, err = station.nextJob(ctx, server, devices, busy)
				if item == nil || err != nil {
					guard.Close()
				}
			}
			if err != nil {
				failures++
				next = time.Now().Add(backoff(failures, err))
				log.Printf("Processing the print queue: %v", err)
				station.update(func(state *status) {
					state.StorageFailed = server.storageFailed.Load()
					state.Activity = notice{key: "Queue error"}
				})
				continue
			}
			if failures > 0 {
				station.update(func(state *status) { state.Activity = notice{} })
			}
			failures = 0
			if item == nil {
				continue
			}
			busy[item.Printer] = true
			workers.Go(func() {
				defer guard.Close()
				defer func() {
					if failure := recover(); failure != nil {
						server.note("panic", item.ID, nil)
						panic(failure)
					}
				}()
				err := station.execute(ctx, server, item, devices)
				select {
				case done <- outcome{item.Printer, err}:
				case <-ctx.Done():
				}
			})
			server.signal()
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
		state.StorageFailed = false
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

func (station *station) shutdown() {
	if station.stop != nil {
		station.stop()
		<-station.done
		station.stop, station.done = nil, nil
	}
}
