package main

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"x-printer/internal/controls"
	"x-printer/internal/release"

	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
	"golang.org/x/sys/windows"
)

func TestUpdateFeed(t *testing.T) {
	pub, key, _ := ed25519.GenerateKey(nil)
	var m release.Manifest
	var status int
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/"+release.Feed || r.Header.Get("Authorization") != "" {
			t.Error("unexpected update request")
		}
		if status != 0 {
			w.WriteHeader(status)
			return
		}
		json.NewEncoder(w).Encode(m)
	}))
	defer server.Close()
	feed := updateFeed{server.URL + "/", "https://print.example.test/", "1.2.9", base64.StdEncoding.EncodeToString(pub)}
	dir := release.Directory(feed.root, "1.2.10")
	m = release.Manifest{Version: "1.2.10", URL: dir + release.Archive, Server: feed.server, Size: 100, Signature2: "signed",
		Installer: dir + release.Program, InstallerSize: 200, SHA256: strings.Repeat("0", 64)}
	sign := func() { m.Signature = base64.StdEncoding.EncodeToString(ed25519.Sign(key, m.Statement())) }
	sign()
	if got, err := feed.check(t.Context()); err != nil || got != m {
		t.Fatalf("new release missing: %+v %v", got, err)
	}
	for _, version := range []string{"1.2.10", "1.10.0", "2.0.0"} {
		feed.version = version
		if got, err := feed.check(t.Context()); err != nil || got.Version != "" {
			t.Fatal("offered a downgrade or reinstallation")
		}
	}
	feed.version = "1.2.9"
	m.Size++
	if _, err := feed.check(t.Context()); !errors.Is(err, release.ErrInvalid) {
		t.Fatal("accepted changed metadata")
	}
	m.Server = "https://other.example.test/"
	sign()
	if _, err := feed.check(t.Context()); !errors.Is(err, release.ErrInvalid) {
		t.Fatal("accepted a different print server")
	}
	m.Server = feed.server
	m.URL = "https://other.example.test/update"
	sign()
	if _, err := feed.check(t.Context()); !errors.Is(err, release.ErrInvalid) {
		t.Fatal("accepted another download origin")
	}
	status = 503
	if _, err := feed.check(t.Context()); err == nil {
		t.Fatal("ignored a server failure")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := feed.check(ctx); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}

func TestUpdateLocksOutClaims(t *testing.T) {
	path := filepath.Join(t.TempDir(), stationDatabase)
	worker, err := openStationStore(path, true, false)
	if err != nil {
		t.Fatal(err)
	}
	defer worker.close()
	controller, err := openStationStore(path, true, true)
	if err != nil {
		t.Fatal(err)
	}
	defer controller.close()
	first, err := worker.lockJobs(false)
	if err != nil {
		t.Fatal(err)
	}
	second, err := worker.lockJobs(false)
	if err != nil {
		t.Fatal(err)
	}
	first.Close()
	if guard, err := controller.lockJobs(true); !errors.Is(err, windows.ERROR_LOCK_VIOLATION) {
		t.Fatalf("updated during print: %v %v", guard, err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	if _, err := controller.waitForIdle(ctx, cancel); !errors.Is(err, context.Canceled) {
		t.Fatal("did not cancel waiting for active job", err)
	}
	guard, err := controller.waitForIdle(t.Context(), func() { second.Close() })
	if err != nil {
		t.Fatal(err)
	}
	if _, err := worker.lockJobs(false); !errors.Is(err, windows.ERROR_LOCK_VIOLATION) {
		t.Fatalf("claimed during update: %v", err)
	}
	guard.Close()
	next, err := worker.lockJobs(false)
	if err != nil {
		t.Fatal(err)
	}
	next.Close()
}

func TestUpdateInstallerRollback(t *testing.T) {
	dir := t.TempDir()
	target, source := filepath.Join(dir, "X Printer.exe"), filepath.Join(dir, "download.exe")
	data := []byte("new release")
	if err := os.WriteFile(target, []byte("previous"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(source, data, 0600); err != nil {
		t.Fatal(err)
	}
	m := release.Manifest{SHA256: fmt.Sprintf("%x", sha256.Sum256(data)), InstallerSize: int64(len(data))}
	file, err := verifiedInstaller(source, m)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if err := os.WriteFile(source, []byte("tampered"), 0600); err == nil {
		t.Fatal("verified file could be replaced during elevation")
	}
	if err := replaceProgram(source, target, func() error { return windows.ERROR_CANCELLED }); !errors.Is(err, windows.ERROR_CANCELLED) {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(target); err != nil || string(got) != "previous" {
		t.Fatal("rollback failed", err)
	}
	if _, err := verifiedInstaller(target, m); !errors.Is(err, release.ErrInvalid) {
		t.Fatal("accepted a modified installer")
	}
	if err := replaceProgram(source, target, func() error { return nil }); err != nil || !sameExecutable(source, target) {
		t.Fatal("swap failed", err)
	}
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 2 {
		t.Fatal("did not remove previous release", err)
	}
	if _, err := programVersion(target); err == nil {
		t.Fatal("accepted foreign program")
	}
}

func TestUpdateRunningProgram(t *testing.T) {
	if os.Getenv("X_PRINTER_TEST_LIVE_COPY") == "1" {
		fmt.Print("ready")
		_, _ = io.Copy(io.Discard, os.Stdin)
		return
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	live := updatedServiceProgram(t, exe)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	child := exec.CommandContext(ctx, live, "-test.run=^TestUpdateRunningProgram$")
	child.Env = append(os.Environ(), "X_PRINTER_TEST_LIVE_COPY=1")
	input, err := child.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	output, err := child.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		input.Close()
		if child.ProcessState == nil {
			_ = child.Wait()
		}
	}()
	var ready [5]byte
	if _, err := io.ReadFull(output, ready[:]); err != nil || string(ready[:]) != "ready" {
		t.Fatal("copy did not start", err)
	}
	if err := replaceProgram(exe, live, func() error { return windows.ERROR_CANCELLED }); !errors.Is(err, windows.ERROR_CANCELLED) || sameExecutable(exe, live) {
		t.Fatal("could not restore a running executable", err)
	}
	if err := replaceProgram(exe, live, func() error {
		input.Close()
		return child.Wait()
	}); err != nil || !sameExecutable(exe, live) {
		t.Fatal("live update failed", err)
	}
	if _, err := os.Stat(previousProgram(live, os.Getpid())); !os.IsNotExist(err) {
		t.Fatal("old image remains", err)
	}
}

func TestUpdateDialog(t *testing.T) {
	app := testPanel(&station{}, testProfile())
	app.preferences.Set(preferences{Language: "zh", Theme: "light"})
	app.updates = newUpdateDialog(func() {
		app.updates.phase.Set(checkingUpdate)
		app.updates.open.Set(true)
	}, func() { app.updates.phase.Set(downloadingUpdate) })
	window := ui.NewTester(func() {
		ui.Column().Style(style.Width(style.Fill), style.Height(style.Fill), style.Justify(style.End)).Children(func() {
			ui.Row().Style(style.Width(style.Fill), style.Height(controls.FooterHeight)).Children(app.preferenceControls)
		})
	}, 640, 420)
	defer window.Close()
	version, ok := window.Find(versionLabel())
	if !ok || version.X < 74 || version.X+version.W > controls.SidebarWidth || version.Y < 375 {
		t.Fatalf("version placement %v %v", version, window.Texts())
	}
	u := app.updates
	click := func(text string) {
		t.Helper()
		if err := window.Click(text); err != nil {
			t.Fatal(err)
		}
	}
	click(versionLabel())
	check := func(text string) {
		t.Helper()
		window.Frame()
		if box, ok := window.Find(text); !ok || box.W <= 0 || box.H <= 0 {
			t.Fatalf("missing %q in %v", text, window.Texts())
		}
	}
	check("正在检查更新…")
	u.manifest = release.Manifest{Version: "2.0.0", Size: 16 << 20, InstallerSize: 24 << 20}
	u.phase.Set(updateOffered)
	check("更新并重启")
	check("更新包 16.0 MB · 安装包 24.0 MB")
	click("更新并重启")
	u.stats.Set(downloadStats{8 << 20, 2 << 20})
	check("50%   8.0 MB / 16.0 MB")
	check("2.0 MB/s")
	window.Key(0, ui.KeyEscape)
	check("正在下载更新…")
	u.fail(release.ErrNotFound)
	check("此更新包已下架。请点击「重试」检查最新版本。")
	click("重试")
	check("正在检查更新…")
	u.phase.Set(installingUpdate)
	check("正在安装更新…")
	u.fail(windows.ERROR_CANCELLED)
	check(chinese["Administrator approval was canceled. Select again to retry."])
	check("重试")
	if err := window.Click("关闭"); err != nil || u.open.Peek() {
		t.Fatal("cannot dismiss error", err)
	}
}
