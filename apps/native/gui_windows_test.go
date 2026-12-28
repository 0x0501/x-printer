package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
	"golang.org/x/sys/windows"
)

func testPanel(worker *station, profile config) *panel {
	snapshot := worker.snapshot()
	return &panel{
		station:      worker,
		profile:      ui.NewSignal(&profile),
		state:        ui.NewSignal(&snapshot),
		preferences:  ui.NewSignal(preferences{Language: "en", Theme: "system"}),
		tokenVisible: ui.NewSignal(false),
		formError:    ui.NewSignal(""),
		history:      ui.NewSignal(false),
	}
}

func TestPrintingStatusAndTray(test *testing.T) {
	for _, item := range []struct {
		name    string
		link    connection
		enabled bool
		heading string
		footer  string
		action  string
	}{
		{"initial", connection{}, false, "Not configured", "Set up the station to print", ""},
		{"rejected", connection{state: unauthorized}, true, "Offline", "", ""},
		{"rejected while paused", connection{state: unauthorized}, false, "Offline", "", ""},
		{"offline", connection{state: disconnected}, true, "Reconnecting…", "", "Pause printing"},
		{"offline while paused", connection{state: disconnected}, false, "Reconnecting…", "", "Resume printing"},
		{"no printer", connection{state: connected}, true, "Connected to server", "Waiting for a printer", "Pause printing"},
		{"paused without printers", connection{state: connected}, false, "Connected to server", "", "Resume printing"},
		{"paused", connection{state: connected, printers: 1}, false, "Connected to server", "", "Resume printing"},
		{"ready", connection{state: connected, printers: 1}, true, "Connected printers", "", "Pause printing"},
		{"fault", connection{state: connected, printers: 2, faults: map[string]string{"Office": "attention"}}, true, "Connected · Printer fault", "", "Pause printing"},
	} {
		test.Run(item.name, func(test *testing.T) {
			profile := testProfile()
			profile.Enabled = item.enabled
			worker := &station{state: status{Connection: item.link}}
			app := testPanel(worker, profile)
			if item.link.heading(item.enabled).key != item.heading || app.footerMessage() != item.footer {
				test.Fatal("inconsistent connection and printing status")
			}
			want := []string{"Open X Printer"}
			if item.action != "" {
				want = append(want, item.action)
			}
			want = append(want, "Quit")
			var labels []string
			for _, entry := range app.trayItems() {
				if entry.Label != "" {
					labels = append(labels, entry.Label)
				}
			}
			if !slices.Equal(labels, want) {
				test.Fatalf("tray actions %v, want %v", labels, want)
			}
			if item.action == "" {
				app.send(togglePrinting)
				if app.profile.Peek().Enabled != item.enabled || worker.snapshot().Warning != "" {
					test.Fatal("a stale tray action changed the station")
				}
			}
		})
	}
}

func TestFooterPrioritizesWarningsAndJobProgress(test *testing.T) {
	info := status{
		Connection: connection{state: connected, printers: 1},
		Activity:   notice{key: "Printing", job: "0123456789ABCDEF", detail: "Office"},
	}
	app := testPanel(&station{state: info}, testProfile())
	if app.footerMessage() != "0123456789ABCDEF · Printing · Office" {
		test.Fatal("missing job progress")
	}
	info.Warning = "Could not save preferences"
	app.state.Set(&info)
	app.formError.Set("Paste the pairing key into Device token.")
	if app.currentIssue().title != "Check connection settings" {
		test.Fatal("settings validation should take priority")
	}
	app.history.Set(true)
	if app.currentIssue().title != info.Warning {
		test.Fatal("history should show station warnings before job progress")
	}
}

func TestConnectionPopover(test *testing.T) {
	app := testPanel(&station{}, testProfile())
	window := ui.NewTester(func() {
		ui.Column().Style(style.Width(style.Fill), style.Height(style.Fill), style.Justify(style.End)).Children(func() {
			ui.Row().Style(style.Width(style.Fill), style.Height(44)).Children(app.printingControls)
		})
	}, 460, 300)
	defer window.Close()
	visible := func(label string, want bool) {
		test.Helper()
		if _, found := window.Find(label); found != want {
			test.Fatalf("expected %q visible=%t, got %v", label, want, window.Texts())
		}
	}
	offline := func(err error) {
		wrapped := &url.Error{Op: "Post", URL: "http://localhost:3000/api/device/heartbeat", Err: err}
		link := connection{state: disconnected, hint: connectionHint(wrapped)}
		app.state.Set(&status{Connection: link})
		if strings.Contains(strings.Join(window.Texts(), " "), "localhost") || link.heading(true).detail != "" {
			test.Fatal("raw request details reached the interface")
		}
	}
	offline(windows.WSAECONNREFUSED)
	visible("The server refused the connection. Check that the print service is running.", true)
	window.Key(0, ui.KeyEscape)
	offline(context.DeadlineExceeded)
	visible("Dismiss", false)
	if err := window.Click("Error details"); err != nil {
		test.Fatal(err)
	}
	visible("The server took too long to respond. Check your network connection.", true)
	if err := window.Click("Dismiss"); err != nil {
		test.Fatal(err)
	}
	visible("Dismiss", false)
	app.state.Set(&status{Connection: connection{state: connected, printers: 1}})
	visible("Error details", false)
	offline(&net.DNSError{})
	visible("The server name could not be resolved. Check your network and DNS settings.", true)
	app.state.Set(&status{Connection: connection{state: unauthorized}})
	visible("Device authorization failed", true)
	app.state.Set(&status{Connection: connection{state: connected, printers: 1}})
	visible("Dismiss", false)
}

func TestPrinterFaultRecovery(t *testing.T) {
	app := testPanel(&station{}, testProfile())
	app.devices = ui.NewSignalFunc([]printer(nil), slices.Equal[[]printer])
	app.selected = map[string]*ui.Signal[bool]{}
	rows := []printer{{Name: "Office", Windows: &windowsState{}}, {Name: "Backup", Fault: "paper_out"}}
	app.state.Set(&status{Connection: connection{state: connected, printers: 1, faults: map[string]string{"Office": "attention"}}})
	app.updatePrinters(rows)
	if app.currentIssue().title != "Printer fault" || app.devices.Peek()[0].Fault != "attention" ||
		app.devices.Peek()[1].Fault != "paper_out" || rows[0].Fault != "" {
		t.Fatal("queue fault did not reach the right printer")
	}
	app.state.Set(&status{Connection: connection{state: connected, printers: 1}})
	app.updatePrinters(rows)
	if app.currentIssue().title != "" || app.devices.Peek()[0].Fault != "" || app.devices.Peek()[1].Fault != "paper_out" {
		t.Fatal("stale warning after queue recovery")
	}
}

func TestInitialPrinterSelection(test *testing.T) {
	office := []printer{{Name: "Office"}}
	for _, item := range []struct {
		name    string
		saved   []string
		devices []printer
		want    bool
	}{
		{"single queue", nil, office, true},
		{"multiple queues", nil, []printer{{Name: "Office"}, {Name: "North"}}, false},
		{"saved printer offline", []string{"North"}, office, false},
	} {
		test.Run(item.name, func(test *testing.T) {
			app := testPanel(&station{}, config{Printers: item.saved})
			app.devices = ui.NewSignalFunc([]printer(nil), slices.Equal[[]printer])
			app.selected = map[string]*ui.Signal[bool]{}
			app.updatePrinters(item.devices)
			selected := app.printerSelection("Office")
			if selected.Peek() != item.want || app.profile.Peek().Enabled {
				test.Fatal("unexpected selection or printing enabled before pairing")
			}
			selected.Set(false)
			app.updatePrinters(office)
			if selected.Peek() {
				test.Fatal("a later scan overwrote the user's selection")
			}
		})
	}
}

func TestJobHistoryLayout(test *testing.T) {
	stamp := time.Date(2026, time.January, 2, 15, 4, 5, 0, time.Local)
	item := record{ID: "0123456789ABCDEF", Printer: "X Printer Simulator", Status: "Completed", JobTime: stamp.UTC().Format(time.RFC3339)}
	app := testPanel(&station{}, testProfile())
	app.records = ui.NewSignalFunc([]record{item}, slices.Equal[[]record])
	app.history.Set(true)
	for _, width := range []float32{428, 596} {
		window := ui.NewTester(app.jobs, width, 320)
		window.Frame()
		number, hasNumber := window.Find(item.ID)
		header, hasHeader := window.Find("Job time")
		date, hasDate := window.Find("2026-01-02 15:04:05")
		printer, hasPrinter := window.Find(item.Printer)
		window.Close()
		if !hasNumber || !hasHeader || !hasDate || !hasPrinter || date.X != header.X || header.Y >= date.Y ||
			date.X < number.X+number.W || date.X+date.W > printer.X || date.Y >= number.Y+number.H || date.Y+date.H <= number.Y {
			test.Fatalf("unexpected history layout at width %v: number=%v header=%v date=%v printer=%v", width, number, header, date, printer)
		}
	}
	window := ui.NewTester(app.footer, 792, 44)
	defer window.Close()
	if _, found := window.Find("Hide to tray"); found {
		test.Fatal("job history still offers a tray action in the footer")
	}
}

func TestIncompleteProfileCannotResume(test *testing.T) {
	for _, profile := range []config{
		{URL: "http://localhost:3000", Device: "Office"},
		{URL: "invalid", Device: "Office", Token: "example", Printers: []string{"Printer"}},
		{URL: "http://localhost:3000", Device: "Office", Token: "example"},
	} {
		worker := &station{}
		worker.restart(profile)
		worker.stop()
		<-worker.done
		app := testPanel(worker, profile)
		if app.canTogglePrinting() || worker.snapshot().Connection.state != unconfigured {
			test.Fatal("incomplete profile can resume printing")
		}
		app.send(togglePrinting)
		if worker.snapshot().Warning != "" || app.profile.Peek().Enabled {
			test.Fatal("unexpected warning or state change before setup")
		}
	}
}

func TestTrayPausesAndResumesSavedProfile(test *testing.T) {
	var advertised atomic.Bool
	advertised.Store(true)
	endpoint := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/api/device/heartbeat":
			var heartbeat struct{ Enabled bool }
			if err := json.NewDecoder(request.Body).Decode(&heartbeat); err != nil {
				test.Error(err)
			}
			advertised.Store(heartbeat.Enabled)
		case "/api/device/claim":
			if !advertised.Load() {
				test.Error("paused station tried to claim a job")
			}
		}
		fmt.Fprint(response, `{"ok":true,"job":null}`)
	}))
	defer endpoint.Close()
	local, err := openStore(filepath.Join(test.TempDir(), "station.sqlite3"))
	if err != nil {
		test.Fatal(err)
	}
	defer local.close()
	profile := testProfile()
	profile.URL = endpoint.URL
	worker := &station{
		local: local, changed: make(chan struct{}, 1), discovered: time.Now(),
		state: status{Connection: connection{state: connected, printers: 1}, Printers: []printer{{Name: "Office"}}},
	}
	app := testPanel(worker, profile)
	defer func() {
		if worker.stop != nil {
			worker.stop()
			<-worker.done
		}
	}()
	for _, enabled := range []bool{false, true} {
		toggle := app.trayItems()[1]
		toggle.Click(toggle, nil)
		timeout := time.After(5 * time.Second)
		for worker.snapshot().Connection.state != connected {
			select {
			case <-worker.changed:
			case <-timeout:
				test.Fatal("station did not reconnect")
			}
		}
		snapshot := worker.snapshot()
		app.state.Set(&snapshot)
		if advertised.Load() != enabled {
			test.Fatal("tray action did not update the server heartbeat")
		}
		var saved config
		if err := local.load(&saved); err != nil {
			test.Fatal(err)
		}
		if saved.Enabled != enabled || app.profile.Peek().Enabled != enabled || saved.Device != profile.Device ||
			!slices.Equal(saved.Printers, profile.Printers) || snapshot.Warning != "" {
			test.Fatal("tray action did not preserve the saved station settings")
		}
	}
}
