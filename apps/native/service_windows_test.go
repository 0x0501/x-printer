package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unsafe"

	"github.com/egoist/mygo/ui"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

func testServiceSetup(name string) (serviceSetup, error) {
	setup, err := newServiceSetup(true)
	if err != nil {
		return serviceSetup{}, err
	}
	setup.name, setup.title = name, name
	setup.database = filepath.Join(filepath.Dir(filepath.Dir(setup.database)), name, stationDatabase)
	setup.target = filepath.Join(filepath.Dir(filepath.Dir(setup.target)), name, "x-printer.exe")
	return setup, nil
}

func TestMain(suite *testing.M) {
	if len(os.Args) == 2 && os.Args[1] == "--service" {
		program, err := os.Executable()
		name := filepath.Base(filepath.Dir(program))
		if err != nil || createSimulator == nil || !strings.HasPrefix(name, "XPrinterTest-") {
			os.Exit(1)
		}
		setup, err := testServiceSetup(name)
		if err != nil || !strings.EqualFold(setup.target, program) || setup.serve() != nil {
			os.Exit(1)
		}
		os.Exit(0)
	}
	os.Exit(suite.Run())
}

func TestInstalledSimulatorService(test *testing.T) {
	if os.Getenv("X_PRINTER_TEST_SERVICE") != "1" {
		test.Skip("requires an elevated Windows test session and the simulator build tag")
	}
	if !windows.GetCurrentProcessToken().IsElevated() || createSimulator == nil {
		test.Fatal("run in an elevated terminal with -tags simulator")
	}
	setup, err := testServiceSetup("XPrinterTest-" + rand.Text())
	if err != nil {
		test.Fatal(err)
	}
	program, err := os.Executable()
	if err != nil {
		test.Fatal(err)
	}
	for _, directory := range []string{filepath.Dir(setup.database), filepath.Dir(setup.target)} {
		if _, err := os.Stat(directory); !os.IsNotExist(err) {
			test.Fatal("unexpected test installation path")
		}
		test.Cleanup(func() {
			if err := os.RemoveAll(directory); err != nil {
				test.Error(err)
			}
		})
	}
	test.Cleanup(func() {
		if err := setup.configure(program, false, false); err != nil {
			test.Error(err)
		}
	})
	if err := setup.configure(program, true, false); err != nil {
		test.Fatal(err)
	}
	if _, running, err := setup.inspect(); err != nil || !running {
		test.Fatalf("missing automatic service: %v", err)
	}
	var claimed atomic.Bool
	var receipts atomic.Int32
	pdf := samplePDF()
	endpoint := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if request.Header.Get("Authorization") != "Bearer "+testProfile().Token {
			response.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch request.URL.Path {
		case "/api/device/claim":
			if claimed.CompareAndSwap(false, true) {
				fmt.Fprintf(response, `{"job":{"id":"0123456789ABCDEF","lease":"test","printer":"X Printer Simulator","url":"/sample","sha256":"%x","settings":{"paper":"A4","orientation":"portrait","copies":1}}}`, sha256.Sum256(pdf))
				return
			}
		case "/sample":
			response.Write(pdf)
			return
		case "/api/device/event":
			var message event
			json.NewDecoder(request.Body).Decode(&message)
			if message.State == completed {
				receipts.Add(1)
			}
		}
		fmt.Fprint(response, `{"ok":true}`)
	}))
	test.Cleanup(endpoint.Close)
	source, err := openStore(filepath.Join(test.TempDir(), stationDatabase))
	if err != nil {
		test.Fatal(err)
	}
	defer source.close()
	profile := testProfile()
	profile.URL, profile.Printers = endpoint.URL, []string{simulatorName}
	controller, err := source.migrate(setup.database, profile)
	if err != nil {
		test.Fatal(err)
	}
	controller.close()
	deadline := time.Now().Add(25 * time.Second)
	for receipts.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(150 * time.Millisecond)
	}
	output, err := os.ReadFile(filepath.Join(filepath.Dir(setup.database), "output", "0123456789ABCDEF.pdf"))
	if err != nil || !bytes.Equal(output, pdf) || receipts.Load() != 1 {
		test.Fatalf("service did not complete simulated job: %v", err)
	}
	updated := updatedServiceProgram(test, program)
	if err := setup.configure(updated, true, false); err != nil {
		test.Fatal(err)
	}
	if !sameExecutable(updated, setup.target) {
		test.Fatal("hot reload did not replace the installed service executable")
	}
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		test.Fatal(err)
	}
	if err := setup.upgrade(program, user.User.Sid.String(), true); err != nil {
		test.Fatal(err)
	}
	if _, running, err := setup.inspect(); err != nil || !running || !sameExecutable(program, setup.target) {
		test.Fatalf("upgrade did not restore the automatic service: %v", err)
	}
	controller, err = setup.openController("")
	if err != nil {
		test.Fatal(err)
	}
	defer controller.close()
	deadline = time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		info, err := controller.serviceStatus()
		if err == nil && info.Connection.state == connected && len(info.History) == 1 && info.History[0].JobTime != "" && receipts.Load() == 1 {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	test.Fatal("service did not resume after restart")
}

func TestServiceDataACL(test *testing.T) {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		test.Fatal(err)
	}
	service, _, _, err := windows.LookupSID("", `NT SERVICE\Spooler`)
	if err != nil {
		test.Fatal(err)
	}
	security, err := dataSecurity(user.User.Sid.String(), service.String())
	if err != nil {
		test.Fatal(err)
	}
	owner, _, err := security.Owner()
	if err != nil || !owner.IsWellKnown(windows.WinBuiltinAdministratorsSid) {
		test.Fatal("invalid data directory owner")
	}
	acl, _, err := security.DACL()
	if err != nil || acl == nil || acl.AceCount != 6 {
		test.Fatal("missing service or user permissions")
	}
}

func TestServiceDeclinedAndForegroundFallback(test *testing.T) {
	path := filepath.Join(test.TempDir(), stationDatabase)
	local, err := openStore(path)
	if err != nil {
		test.Fatal(err)
	}
	defer local.close()
	worker := &station{local: local, system: &testPrinter{}, changed: make(chan struct{}, 1)}
	control := backgroundControl{worker: worker, setup: serviceSetup{name: "XPrinterTest-" + rand.Text()}}
	if err := control.setupFailed(true, windows.ERROR_CANCELLED); !errors.Is(err, windows.ERROR_CANCELLED) || control.active {
		test.Fatal("declined elevation did not return to foreground mode")
	}
	if enabled, err := local.backgroundEnabled(); err != nil || enabled {
		test.Fatalf("declined approval would prompt again: %v", err)
	}
	if err := control.start(test.Context(), config{}); err != nil {
		test.Fatal(err)
	}
	defer control.stop()
	deadline := time.After(3 * time.Second)
	for len(worker.snapshot().Printers) == 0 {
		select {
		case <-worker.changed:
		case <-deadline:
			test.Fatal("foreground printer discovery did not resume")
		}
	}
	if err := control.setupFailed(false, windows.ERROR_CANCELLED); err == nil {
		test.Fatal("canceled removal was reported as successful")
	}
}

func TestServiceMigrationAndOptOut(test *testing.T) {
	root := test.TempDir()
	source, err := openStore(filepath.Join(root, "original.sqlite3"))
	if err != nil {
		test.Fatal(err)
	}
	defer source.close()
	if enabled, err := source.backgroundEnabled(); err != nil || !enabled {
		test.Fatalf("first launch should enable background printing: %v", err)
	}
	profile := testProfile()
	profile.Enabled = false
	if err := source.save(profile); err != nil {
		test.Fatal(err)
	}
	client := testAPI(test, profile)
	message := event{lease{"0123456789ABCDEF", "first"}, client.device, completed, ""}
	if err := source.begin(client, message, &job{Printer: "Office"}); err != nil {
		test.Fatal(err)
	}
	path := filepath.Join(root, stationDatabase)
	shared, err := source.migrate(path, profile)
	if err != nil {
		test.Fatal(err)
	}
	defer func() {
		if shared != nil {
			shared.close()
		}
	}()
	if !shared.machine {
		test.Fatal("service profile was not migrated")
	}
	if _, err := source.migrate(path, profile); err == nil {
		test.Fatal("migration overwrote existing service data")
	}
	worker, err := openStationStore(path, true, false)
	if err != nil {
		test.Fatal(err)
	}
	defer worker.close()
	if _, err := openStationStore(path, true, false); err == nil {
		test.Fatal("second printer worker started")
	}
	var restored config
	if err := worker.load(&restored); err != nil || !reflect.DeepEqual(restored, profile) {
		test.Fatalf("paused profile lost during migration: %v", err)
	}
	var data []byte
	if err := worker.db.QueryRow("SELECT encrypted FROM profile").Scan(&data); err != nil || bytes.Contains(data, []byte(profile.Token)) {
		test.Fatal("pairing token stored in plaintext")
	}
	if pending, err := worker.pending(client); err != nil || pending == nil || *pending != message {
		test.Fatal("pending receipt lost during migration")
	}
	if err := shared.setBackground(false); err != nil {
		test.Fatal(err)
	}
	info := status{
		Connection: connection{state: connected, printers: 2, faults: map[string]string{"Office": "attention"}}, Activity: notice{"Printing", message.ID, "Office"},
		Printers: []printer{{Name: "Office"}}, History: []record{{ID: message.ID}}, StorageFailed: true,
	}
	if err := worker.publish(info); err != nil {
		test.Fatal(err)
	}
	shared.close()
	shared = nil
	reopened, err := openStationStore(path, true, true)
	if err != nil {
		test.Fatal(err)
	}
	defer reopened.close()
	if enabled, err := reopened.backgroundEnabled(); err != nil || enabled {
		test.Fatal("service status updates or reopening overwrote the opt-out")
	}
	if actual, err := reopened.serviceStatus(); err != nil || !reflect.DeepEqual(info, actual) {
		test.Fatalf("service status did not reach controller: %+v %v", actual, err)
	}
}

func updatedServiceProgram(test *testing.T, program string) string {
	test.Helper()
	updated := filepath.Join(test.TempDir(), "x-printer.exe")
	if err := copyExecutable(program, updated); err != nil {
		test.Fatal(err)
	}
	file, err := os.OpenFile(updated, os.O_WRONLY|os.O_APPEND, 0)
	if err != nil {
		test.Fatal(err)
	}
	_, err = file.Write([]byte{1})
	if err := errors.Join(err, file.Close()); err != nil {
		test.Fatal(err)
	}
	return updated
}

func TestServiceAppName(test *testing.T) {
	if _, err := os.Stat("printer_windows_amd64.syso"); os.IsNotExist(err) {
		test.Skip("generate the Windows application resources with go run ./cmd/build -resources")
	}
	program, err := os.Executable()
	if err != nil {
		test.Fatal(err)
	}
	if _, err := programVersion(program); err != nil {
		test.Fatal(err)
	}
	size, err := windows.GetFileVersionInfoSize(program, nil)
	if err != nil || size == 0 {
		test.Fatalf("missing version resource: %v", err)
	}
	data := make([]byte, size)
	block := unsafe.Pointer(&data[0])
	if err := windows.GetFileVersionInfo(program, 0, size, block); err != nil {
		test.Fatal(err)
	}
	var value *uint16
	var length uint32
	if err := windows.VerQueryValue(block, `\StringFileInfo\040904b0\FileDescription`, unsafe.Pointer(&value), &length); err != nil {
		test.Fatal(err)
	}
	if windows.UTF16ToString(unsafe.Slice(value, length)) != appName {
		test.Fatal("the Windows file description must be X Printer")
	}
}

func TestServiceExecutableUpdate(test *testing.T) {
	program, err := os.Executable()
	if err != nil {
		test.Fatal(err)
	}
	target := updatedServiceProgram(test, program)
	if sameExecutable(program, target) {
		test.Fatal("different builds of the same app must trigger an update")
	}
	if err := copyExecutable(program, target); err != nil {
		test.Fatal(err)
	}
	if !sameExecutable(program, target) {
		test.Fatal("an unchanged build must skip the update")
	}
}

func TestServiceOwnership(test *testing.T) {
	physical, err := newServiceSetup(false)
	if err != nil {
		test.Fatal(err)
	}
	simulation, err := newServiceSetup(true)
	if err != nil {
		test.Fatal(err)
	}
	if physical.database == simulation.database || physical.name == simulation.name || physical.target == simulation.target {
		test.Fatal("simulator and physical installations overlap")
	}
	configuration := mgr.Config{BinaryPathName: windows.ComposeCommandLine([]string{physical.target, "--service"}), ServiceStartName: serviceAccount}
	if !physical.owns(configuration) || simulation.owns(configuration) {
		test.Fatal("service ownership mismatch")
	}
	configuration.BinaryPathName += " --extra"
	if physical.owns(configuration) {
		test.Fatal("accepted a different command line")
	}
}

func TestBackgroundSetting(test *testing.T) {
	for _, simulated := range []bool{false, true} {
		app := testPanel(&station{}, testProfile())
		app.simulated = simulated
		app.control = &backgroundControl{active: true}
		app.autoStart = ui.NewSignal(true)
		app.changing = ui.NewSignal(false)
		app.setupHint = ui.NewSignal("")
		app.device, app.token = ui.NewSignal("Office"), ui.NewSignal("")
		app.devices = ui.NewSignalFunc([]printer{{Name: "Office printer"}}, slices.Equal[[]printer])
		app.selected = map[string]*ui.Signal[bool]{"Office printer": ui.NewSignal(true)}
		window := ui.NewTester(app.settings, 600, 540)
		text := window.Texts()
		token, hasToken := window.Find("Show device token")
		background, hasBackground := window.Find("Background printing")
		hint, hasHint := window.Find("Starts with Windows and prints even when nobody is signed in.")
		printers, hasPrinters := window.Find("Local printers")
		printerRow, hasPrinter := window.Find("Office printer")
		window.Close()
		if !hasToken || !hasBackground || !hasHint || !hasPrinters || !hasPrinter ||
			slices.Contains(text, "Install for this user") || slices.Contains(text, "Simulation only · Jobs are saved as PDFs") != simulated {
			test.Fatalf("simulated=%v unexpected settings %v", simulated, text)
		}
		if background.Y < token.Y+token.H || background.Y+background.H > printers.Y {
			test.Fatalf("expected background printing between device fields and printers: %v %v %v", token, background, printers)
		}
		if background.X != printerRow.X || background.W != printerRow.W {
			test.Fatalf("expected aligned checkbox rows: %v %v", background, printerRow)
		}
		if hint.X <= background.X || hint.Y > background.Y+background.H/2 || hint.Y+hint.H < background.Y+background.H/2 {
			test.Fatalf("expected inline background printing hint: %v %v", background, hint)
		}
	}
}

func TestUnattendedPrinting(test *testing.T) {
	path := filepath.Join(test.TempDir(), stationDatabase)
	local, err := openStationStore(path, true, true)
	if err != nil {
		test.Fatal(err)
	}
	defer func() {
		if local != nil {
			local.close()
		}
	}()
	system := &testPrinter{}
	printerName := "Office"
	service := printService{path: path, backend: func(*store) (printBackend, error) { return system, nil }}
	if createSimulator != nil {
		printerName = simulatorName
		service = serviceSetup{database: path, simulated: true}.printWorker()
		if _, err := local.simulatorPreset("mono-duplex"); err != nil {
			test.Fatal(err)
		}
	}
	var issued atomic.Bool
	var allowJob atomic.Bool
	var completedJobs atomic.Int32
	var available atomic.Bool
	pdf := samplePDF()
	endpoint := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/api/device/heartbeat":
			var heartbeat struct{ Enabled bool }
			json.NewDecoder(request.Body).Decode(&heartbeat)
			available.Store(heartbeat.Enabled)
		case "/api/device/claim":
			if allowJob.Load() && issued.CompareAndSwap(false, true) {
				fmt.Fprintf(response, `{"job":{"id":"0123456789ABCDEF","lease":"first","printer":%q,"url":"/sample","sha256":"%x","settings":{"paper":"A4","orientation":"portrait","copies":1}}}`, printerName, sha256.Sum256(pdf))
				return
			}
		case "/sample":
			response.Write(pdf)
			return
		case "/api/device/event":
			var message event
			json.NewDecoder(request.Body).Decode(&message)
			if message.State == completed {
				completedJobs.Add(1)
			}
		}
		fmt.Fprint(response, `{"ok":true}`)
	}))
	defer endpoint.Close()
	profile := testProfile()
	profile.Printers = []string{printerName}
	profile.URL = endpoint.URL
	profile.Enabled = false
	if err := local.save(profile); err != nil {
		test.Fatal(err)
	}
	requests, changes := make(chan svc.ChangeRequest, 1), make(chan svc.Status, 4)
	done := make(chan uint32, 1)
	go func() {
		_, code := service.Execute(nil, requests, changes)
		done <- code
	}()
	defer func() {
		requests <- svc.ChangeRequest{Cmd: svc.Shutdown}
		select {
		case code := <-done:
			if code != 0 || available.Load() {
				test.Errorf("service did not shut down cleanly: %d", code)
			}
			stopped, err := openStationStore(path, true, false)
			if err != nil {
				test.Error(err)
				return
			}
			defer stopped.close()
			if _, err := stopped.serviceStatus(); err == nil {
				test.Error("stale service state after shutdown")
			}
		case <-time.After(5 * time.Second):
			test.Error("service shutdown timed out")
		}
	}()
	for _, want := range []svc.State{svc.StartPending, svc.Running} {
		select {
		case change := <-changes:
			if change.State != want {
				test.Fatalf("unexpected service state %v", change.State)
			}
		case <-time.After(5 * time.Second):
			test.Fatal("service startup timed out")
		}
	}
	wait := func(condition func() bool) {
		test.Helper()
		deadline := time.Now().Add(9 * time.Second)
		for !condition() {
			if time.Now().After(deadline) {
				test.Fatal("service did not reach expected state")
			}
			time.Sleep(40 * time.Millisecond)
		}
	}
	wait(func() bool {
		info, err := local.serviceStatus()
		return err == nil && info.Connection.state == connected && !available.Load() &&
			(createSimulator == nil || slices.Equal(info.Printers, []printer{{Name: simulatorName, Duplex: true}}))
	})
	profile.Enabled = true
	if err := local.save(profile); err != nil {
		test.Fatal(err)
	}
	local.close()
	local = nil
	allowJob.Store(true)
	wait(func() bool { return completedJobs.Load() == 1 })
	if createSimulator != nil {
		output, err := os.ReadFile(filepath.Join(filepath.Dir(path), "output", "0123456789ABCDEF.pdf"))
		if err != nil || !bytes.Equal(output, pdf) {
			test.Fatalf("simulator service output mismatch: %v", err)
		}
	} else if system.prints.Load() != 1 {
		test.Fatal("job did not print exactly once after the controller closed")
	}
	if !available.Load() {
		test.Fatal("station did not resume")
	}
	controller, err := openStationStore(path, true, true)
	if err != nil {
		test.Fatal(err)
	}
	defer controller.close()
	wait(func() bool {
		info, err := controller.serviceStatus()
		return err == nil && len(info.History) == 1 && info.History[0].Status == "Completed" && info.History[0].JobTime != ""
	})
	profile.Enabled = false
	if err := controller.save(profile); err != nil {
		test.Fatal(err)
	}
	wait(func() bool { return !available.Load() })
}

func TestServiceWaitsForFirstProfile(test *testing.T) {
	path := filepath.Join(test.TempDir(), stationDatabase)
	ctx, cancel := context.WithCancel(test.Context())
	service := printService{path: path}
	err := service.run(ctx, cancel)
	_, statErr := os.Stat(path)
	if err != nil || !os.IsNotExist(statErr) {
		test.Fatalf("service should wait for the controller's migration: %v", err)
	}
}

func TestServiceReadyRequiresWorkingStation(t *testing.T) {
	path := filepath.Join(t.TempDir(), stationDatabase)
	local, err := openStationStore(path, true, true)
	if err != nil {
		t.Fatal(err)
	}
	defer local.close()
	if _, err := local.db.Exec("INSERT INTO profile(singleton, encrypted) VALUES(1, x'00')"); err != nil {
		t.Fatal(err)
	}
	service := printService{path: path, backend: func(*store) (printBackend, error) { return &testPrinter{}, nil }}
	ready := false
	if err := service.run(t.Context(), func() { ready = true }); err == nil || ready {
		t.Fatalf("service accepted an unreadable profile: ready=%t err=%v", ready, err)
	}
	if err := local.save(config{}); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	err = service.run(ctx, func() {
		_, readErr := local.serviceStatus()
		ready = readErr == nil
		cancel()
	})
	if err != nil || !ready {
		t.Fatalf("station did not publish before reporting Running: ready=%t err=%v", ready, err)
	}
}
