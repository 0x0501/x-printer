package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"x-printer/internal/release"
	"x-printer/internal/testfixture"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func eventually(t *testing.T, what string, check func() bool) {
	t.Helper()
	deadline := time.Now().Add(45 * time.Second)
	for !check() {
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for " + what)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func buildClient(t *testing.T, config buildConfig, name, directory string) string {
	t.Helper()
	must(t, os.MkdirAll(directory, 0700))
	// Go's linker reads .syso files directly, bypassing source overlays.
	// Stay outside the watched dev tree and leave its build artifacts alone.
	src := t.TempDir()
	for _, dir := range []string{"assets", "internal"} {
		must(t, os.CopyFS(filepath.Join(src, dir), os.DirFS(dir)))
	}
	files, err := filepath.Glob("*.go")
	must(t, err)
	for _, file := range append(files, "go.mod", "go.sum") {
		if strings.HasSuffix(file, "_test.go") {
			continue
		}
		source := file
		if file == "service_identity_windows.go" {
			source = filepath.Join("cmd/build/testdata", file)
		}
		data, err := os.ReadFile(source)
		must(t, err)
		must(t, os.WriteFile(filepath.Join(src, file), data, 0600))
	}
	must(t, writeResources(config, filepath.Join(src, "printer_windows_amd64.syso")))
	exe := filepath.Join(directory, release.Program)
	cmd := exec.CommandContext(t.Context(), "go", "build", "-mod=readonly", "-trimpath", "-tags=simulator",
		"-ldflags="+config.flags(false)+" -X main.testName="+name, "-o", exe, ".")
	cmd.Dir = src
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("building v%s: %v %s", config.version, err, out)
	}
	return exe
}

type updateStation struct {
	name             string
	pdf              []byte
	offered, claimed atomic.Int32
	receipts         [2]atomic.Int32
}

// Hold a real transfer mid-stream so even fast loopback connections exercise
// the loading and progress states, including the rate measurement interval.
type updateSource struct {
	root              string
	checks, downloads atomic.Int32
	check, resume     chan struct{}
}

func (source *updateSource) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Authorization") != "" {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	path := filepath.Join(source.root, r.URL.Path)
	switch r.URL.Path {
	case "/" + release.Feed:
		if source.checks.Add(1) == 1 && source.check != nil {
			select {
			case <-source.check:
			case <-r.Context().Done():
				return
			}
		}
	case "/windows/v1.2.1/" + release.Archive:
		attempt := source.downloads.Add(1)
		if source.resume != nil {
			data, err := os.ReadFile(path)
			if err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
			w.Header().Set("Content-Length", strconv.Itoa(len(data)))
			if attempt == 1 {
				data[len(data)/2] ^= 1
			} else {
				first, half := len(data)/4, len(data)/2
				w.Write(data[:first])
				time.Sleep(450 * time.Millisecond)
				w.Write(data[first:half])
				select {
				case <-source.resume:
				case <-r.Context().Done():
					return
				}
				data = data[half:]
			}
			w.Write(data)
			return
		}
	default:
		http.NotFound(w, r)
		return
	}
	http.ServeFile(w, r, path)
}

var jobNumbers = [...]string{"0123456789ABCDEF", "FEDCBA9876543210"}

func (station *updateStation) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Authorization") != "Bearer test-only-secret" {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	switch r.URL.Path {
	case "/api/device/claim":
		n := station.claimed.Load()
		if n < station.offered.Load() && station.claimed.CompareAndSwap(n, n+1) {
			fmt.Fprintf(w, `{"job":{"id":%q,"lease":"e2e","printer":"X Printer Simulator","url":"/sample","sha256":"%x","settings":{"paper":"A4","orientation":"portrait","copies":1}}}`, jobNumbers[n], sha256.Sum256(station.pdf))
			return
		}
	case "/sample":
		w.Write(station.pdf)
		return
	case "/api/device/event":
		var message struct{ ID, State, DeviceID string }
		if json.NewDecoder(r.Body).Decode(&message) != nil || message.DeviceID != station.name {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if i := slices.Index(jobNumbers[:], message.ID); i >= 0 && message.State == "completed" {
			station.receipts[i].Add(1)
		}
	}
	fmt.Fprint(w, `{"ok":true}`)
}

// Use MyGo's accessibility protocol from a separate process. No direct calls
// to the dialog, installer, service upgrade or re-launch code.
type desktop string

type uiNode struct {
	Key          any
	Label, Value string
	States       []string
}

func (socket desktop) call(method string, params any) ([]uiNode, error) {
	conn, err := net.DialTimeout("unix", string(socket), time.Second)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(4 * time.Second))
	if err := json.NewEncoder(conn).Encode(map[string]any{"id": 1, "method": method, "params": params}); err != nil {
		return nil, err
	}
	var response struct {
		Result struct{ Nodes []uiNode }
		Error  *struct{ Message string }
	}
	if err := json.NewDecoder(conn).Decode(&response); err != nil {
		return nil, err
	}
	if response.Error != nil {
		return nil, errors.New(response.Error.Message)
	}
	return response.Result.Nodes, nil
}

func (socket desktop) wait(t *testing.T, key, label string) {
	t.Helper()
	var last string
	defer func() {
		if t.Failed() {
			t.Logf("last UI state: %s", last)
		}
	}()
	eventually(t, key+" "+label, func() bool {
		nodes, err := socket.call("tree", nil)
		if err != nil {
			last = err.Error()
			return false
		}
		last = ""
		for _, node := range nodes {
			if node.Key == key || key == "" || node.Key == "update-title" || node.Key == "version" {
				last += fmt.Sprintf("%v=%s %v ", node.Key, node.Label, node.States)
			}
			if (key == "" || node.Key == key) && (label == "" || node.Label == label || node.Value == label) && !slices.Contains(node.States, "disabled") {
				return true
			}
		}
		return false
	})
}

func (socket desktop) press(t *testing.T, key string) {
	t.Helper()
	socket.wait(t, key, "")
	_, err := socket.call("act", map[string]string{"action": "press", "key": key})
	must(t, err)
}

func (socket desktop) checkTransfer(t *testing.T, dir string) {
	t.Helper()
	archive, err := os.Stat(filepath.Join(dir, release.Archive))
	must(t, err)
	installer, err := os.Stat(filepath.Join(dir, release.Program))
	must(t, err)
	sizes := fmt.Sprintf("Update %.1f MB · Installer %.1f MB", float64(archive.Size())/(1<<20), float64(installer.Size())/(1<<20))
	socket.wait(t, "", sizes)
	eventually(t, "non-zero download rate and partial progress", func() bool {
		nodes, err := socket.call("tree", nil)
		if err != nil {
			return false
		}
		var rate, progress string
		for _, node := range nodes {
			if strings.HasSuffix(node.Label, "B/s") && node.Label != "0 B/s" {
				rate = node.Label
			}
			var percent int
			if _, err := fmt.Sscanf(node.Label, "%d%%", &percent); err == nil && percent > 0 && percent < 100 {
				progress = node.Label
			}
		}
		if rate == "" || progress == "" {
			return false
		}
		t.Logf("%s, %s at %s", sizes, progress, rate)
		return true
	})
}

func digest(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	must(t, err)
	return fmt.Sprintf("%x", sha256.Sum256(data))
}

func servicePID(t *testing.T, name, target string) uint32 {
	t.Helper()
	manager, err := mgr.Connect()
	must(t, err)
	defer manager.Disconnect()
	service, err := manager.OpenService(name)
	if errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
		return 0
	}
	must(t, err)
	defer service.Close()
	state, err := service.Query()
	must(t, err)
	config, err := service.Config()
	must(t, err)
	args, err := windows.DecomposeCommandLine(config.BinaryPathName)
	must(t, err)
	if !slices.Equal(args, []string{target, "--service"}) || state.State != svc.Running || state.ProcessId == 0 ||
		config.StartType != mgr.StartAutomatic || !strings.EqualFold(config.ServiceStartName, "NT AUTHORITY\\LocalService") {
		t.Fatalf("expected automatic LocalService, got %+v %+v", state, config)
	}
	return state.ProcessId
}

func checkLockedInstallation(t *testing.T, ui desktop, name, path, before string, pid uint32) uint32 {
	t.Helper()
	// Deny rename while allowing the real service to start from the old EXE.
	handle, err := windows.CreateFile(windows.StringToUTF16Ptr(path), windows.GENERIC_READ,
		windows.FILE_SHARE_READ, nil, windows.OPEN_EXISTING, 0, 0)
	must(t, err)
	defer windows.CloseHandle(handle)
	ui.press(t, "update-install")
	ui.wait(t, "update-retry", "")
	restored := servicePID(t, name, path)
	if restored == 0 || restored == pid || digest(t, path) != before {
		t.Fatal("previous service was not restored after Windows denied the replacement")
	}
	t.Logf("locked installation recovered v1.2.0 service PID %d -> %d", pid, restored)
	return restored
}

func TestWindowsOnlineUpdate(t *testing.T) {
	mode := os.Getenv("X_PRINTER_TEST_UPDATE")
	switch mode {
	case "":
		t.Skip("set X_PRINTER_TEST_UPDATE to foreground, service, download or disabled")
	case "service", "download", "disabled":
		if !windows.GetCurrentProcessToken().IsElevated() {
			t.Fatal("machine installation tests require an elevated Windows terminal")
		}
	case "foreground":
	default:
		t.Fatal("unknown update test mode")
	}
	t.Chdir("../..")
	t.Setenv("GOWORK", "off")
	work := t.TempDir()
	name := "XPrinterTest-" + rand.Text()
	station := &updateStation{name: name, pdf: testfixture.PDF()}
	server := httptest.NewServer(station)
	defer server.Close()
	source := &updateSource{root: filepath.Join(work, "feed")}
	if mode == "foreground" {
		source.check, source.resume = make(chan struct{}), make(chan struct{})
	}
	updates := httptest.NewServer(source)
	defer updates.Close()
	pub, key, err := ed25519.GenerateKey(nil)
	must(t, err)
	config := buildConfig{server.URL + "/", "1.2.0", updates.URL + "/", base64.StdEncoding.EncodeToString(pub)}
	old := buildClient(t, config, name, filepath.Join(work, "Downloads"))
	config.version = "1.2.1"
	dir := filepath.Join(source.root, "windows", "v"+config.version)
	next := buildClient(t, config, name, dir)
	must(t, config.publishFiles(dir, base64.StdEncoding.EncodeToString(key)))
	must(t, os.Rename(filepath.Join(dir, filepath.Base(release.Feed)), filepath.Join(source.root, release.Feed)))
	before, after := digest(t, old), digest(t, next)
	t.Logf("%s %s v1.2.0 -> v1.2.1, sha256 %s", mode, name, after)

	db := filepath.Join(work, "user", "station.sqlite3")
	t.Setenv("X_PRINTER_DB", db)
	t.Setenv("MYGO_AUTOMATION", "")
	for _, key := range []string{"X_PRINTER_DEVICE_TOKEN", "X_PRINTER_DEVICE_ID", "X_PRINTER_SIMULATOR_PROFILE", "X_PRINTER_SIMULATOR_BEHAVIOR", "X_PRINTER_SIMULATOR_RELEASE"} {
		t.Setenv(key, "")
	}
	run := func(action string) error {
		ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, old, action)
		out, err := cmd.CombinedOutput()
		if err != nil {
			return fmt.Errorf("%s: %w %s", action, err, out)
		}
		return nil
	}
	must(t, run("--seed-test-station"))
	exe, output := old, filepath.Join(filepath.Dir(db), "output")
	var installed string
	var originalService uint32
	if mode != "foreground" {
		programs, err := windows.KnownFolderPath(windows.FOLDERID_ProgramFiles, 0)
		must(t, err)
		data, err := windows.KnownFolderPath(windows.FOLDERID_ProgramData, 0)
		must(t, err)
		for _, parent := range []string{programs, data} {
			path := filepath.Join(parent, name)
			if _, err := os.Lstat(path); !os.IsNotExist(err) {
				t.Fatal("unexpected installation path", path, err)
			}
			defer func() {
				if err := os.RemoveAll(path); err != nil {
					t.Error(err)
				}
			}()
		}
		installed = filepath.Join(programs, name, release.Program)
		if servicePID(t, name, installed) != 0 {
			t.Fatal("test service name already in use")
		}
		if mode != "disabled" {
			defer func() {
				if err := run("--uninstall"); err != nil {
					t.Error(err)
				} else if servicePID(t, name, installed) != 0 {
					t.Error("test service was not removed")
				}
			}()
			must(t, run("--register"))
			originalService = servicePID(t, name, installed)
			if originalService == 0 || digest(t, installed) != before {
				t.Fatal("v1.2.0 service installation missing")
			}
			output = filepath.Join(data, name, "output")
			if mode == "service" {
				exe = installed
			}
		} else {
			// An older local copy that doesn't match the running download.
			buildClient(t, buildConfig{config.server, "1.1.9", config.root, config.public}, name, filepath.Dir(installed))
		}
	}
	releaseJob := filepath.Join(work, "resume")
	if mode == "foreground" {
		t.Setenv("X_PRINTER_SIMULATOR_BEHAVIOR", "hold")
		t.Setenv("X_PRINTER_SIMULATOR_RELEASE", releaseJob)
	}
	socket := filepath.Join(work, "ui.sock")
	ui := desktop(socket)
	cmd := exec.Command(exe)
	cmd.Env = append(os.Environ(), "MYGO_AUTOMATION="+socket)
	cmd.Stderr = os.Stderr
	station.offered.Store(1)
	must(t, cmd.Start())
	done := make(chan error, 1)
	go func() { done <- cmd.Wait(); close(done) }()
	var child *os.Process
	defer func() {
		_ = os.WriteFile(releaseJob, nil, 0600)
		_ = os.WriteFile(socket+".quit", nil, 0600)
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			_ = cmd.Process.Kill()
			<-done
		}
		if child != nil {
			stopped := make(chan struct{})
			go func() { _, _ = child.Wait(); close(stopped) }()
			select {
			case <-stopped:
			case <-time.After(5 * time.Second):
				t.Error("new tray did not exit")
				_ = child.Kill()
				<-stopped
			}
		}
		if t.Failed() {
			files, _ := filepath.Glob(filepath.Join(filepath.Dir(db), "logs", "*.log"))
			for _, file := range files {
				data, _ := os.ReadFile(file)
				t.Logf("station log: %s", data)
			}
		}
	}()
	ui.wait(t, "version", "v1.2.0 · Check for updates")
	if mode == "foreground" {
		eventually(t, "active print", func() bool { return station.claimed.Load() == 1 })
	} else {
		eventually(t, "pre-upgrade receipt", func() bool { return station.receipts[0].Load() == 1 })
	}
	ui.press(t, "version")
	if mode == "foreground" {
		ui.wait(t, "update-title", "Checking for updates…")
		close(source.check)
	}
	if mode == "service" {
		originalService = checkLockedInstallation(t, ui, name, installed, before, originalService)
		ui.press(t, "update-retry")
	}
	ui.press(t, "update-install")
	if mode == "foreground" {
		ui.wait(t, "update-retry", "")
		if source.downloads.Load() != 1 || digest(t, exe) != before {
			t.Fatal("unexpected installation on corrupt download")
		}
		t.Log("corrupt archive rejected, original unchanged")
		ui.press(t, "update-retry")
		ui.press(t, "update-install")
		ui.checkTransfer(t, dir)
		close(source.resume)
		ui.wait(t, "update-title", "Waiting for printing to finish…")
		if station.receipts[0].Load() != 0 || digest(t, exe) != before {
			t.Fatal("installation didn't wait for print")
		}
		t.Log("installer waiting for active job")
		must(t, os.WriteFile(releaseJob, nil, 0600))
	}
	select {
	case err := <-done:
		must(t, err)
	case <-time.After(90 * time.Second):
		t.Fatal("old tray did not exit after clicking Update and restart")
	}
	eventually(t, "replacement tray PID", func() bool {
		data, err := os.ReadFile(socket + ".pid")
		pid, _ := strconv.Atoi(string(data))
		if err != nil || pid <= 0 || pid == cmd.Process.Pid {
			return false
		}
		child, err = os.FindProcess(pid)
		return err == nil
	})
	ui.wait(t, "version", "v1.2.1 · Check for updates")
	if digest(t, exe) != after || installed != "" && digest(t, installed) != after {
		t.Fatal("installed SHA-256 mismatch")
	}
	t.Logf("tray PID %d -> %d, verified executable SHA-256", cmd.Process.Pid, child.Pid)
	if originalService != 0 {
		pid := servicePID(t, name, installed)
		if pid == 0 || pid == originalService {
			t.Fatal("service was not replaced")
		}
		t.Logf("automatic service PID %d -> %d", originalService, pid)
	} else if mode == "disabled" && servicePID(t, name, installed) != 0 {
		t.Fatal("upgrade re-enabled a disabled service")
	}
	ui.press(t, "version")
	ui.wait(t, "update-title", "X Printer is up to date")
	ui.press(t, "update-close")
	station.offered.Store(2)
	eventually(t, "post-upgrade receipt", func() bool { return station.receipts[1].Load() == 1 })
	ui.press(t, "history")
	for i, id := range jobNumbers {
		ui.wait(t, "", id)
		data, err := os.ReadFile(filepath.Join(output, id+".pdf"))
		must(t, err)
		if !bytes.Equal(data, station.pdf) || station.receipts[i].Load() != 1 {
			t.Fatal("unexpected output or duplicate receipt", id)
		}
	}
	if source.checks.Load() != source.downloads.Load()+1 || source.downloads.Load() == 0 {
		t.Fatal("unexpected number of feed requests or downloads")
	}
	t.Logf("%d feed checks, %d downloads, two matching PDFs and one receipt per job, history preserved", source.checks.Load(), source.downloads.Load())
}
