package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"x-printer/internal/release"
)

func TestReleaseConfig(t *testing.T) {
	t.Setenv("X_PRINTER_URL", "https://print.example.test")
	t.Setenv("GITHUB_REF", "refs/tags/win-v1.2.3")
	t.Setenv("X_PRINTER_UPDATE_URL", "https://updates.example.test")
	key, _, _ := ed25519.GenerateKey(nil)
	t.Setenv("X_PRINTER_UPDATE_PUBLIC_KEY", base64.StdEncoding.EncodeToString(key))
	c, err := configuration()
	if err != nil || c.version != "1.2.3" || c.root != "https://updates.example.test/" {
		t.Fatal(c, err)
	}
	for _, key := range []string{"GITHUB_REF", "X_PRINTER_UPDATE_URL", "X_PRINTER_UPDATE_PUBLIC_KEY"} {
		t.Run(key, func(t *testing.T) {
			values := map[string]string{"GITHUB_REF": "refs/tags/win-v1.2.3-beta", "X_PRINTER_UPDATE_URL": "http://unsafe.example.test", "X_PRINTER_UPDATE_PUBLIC_KEY": "bad"}
			t.Setenv(key, values[key])
			if _, err := configuration(); err == nil {
				t.Fatal("accepted unsafe release settings")
			}
		})
	}
}

// Exercise the actual pinned MyGo installer and Windows GUI-subsystem pipes.
func TestMyGoSignedUpdate(t *testing.T) {
	if testing.Short() {
		t.Skip("builds a disposable Windows executable")
	}
	root := t.TempDir()
	server := httptest.NewServer(http.FileServer(http.Dir(root)))
	defer server.Close()
	pub, key, _ := ed25519.GenerateKey(nil)
	c := buildConfig{"https://print.example.test/", "1.2.9", server.URL + "/", base64.StdEncoding.EncodeToString(pub)}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Minute)
	defer cancel()
	compressed, err := c.updater()
	if err != nil {
		t.Fatal(err)
	}
	gz, err := gzip.NewReader(bytes.NewReader(compressed))
	if err != nil {
		t.Fatal(err)
	}
	defer gz.Close()
	c.version = "1.3.0"
	dir := filepath.Join(root, "windows", "v"+c.version)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	next, err := io.ReadAll(gz)
	if err != nil {
		t.Fatal(err)
	}
	next = append(next, 1)
	if err := os.WriteFile(filepath.Join(dir, release.Program), next, 0600); err != nil {
		t.Fatal(err)
	}
	if err := c.publishFiles(dir, base64.StdEncoding.EncodeToString(make([]byte, 64))); err == nil {
		t.Fatal("accepted wrong key")
	}
	if err := c.publishFiles(dir, base64.StdEncoding.EncodeToString(key)); err != nil {
		t.Fatal(err)
	}
	payload, err := os.ReadFile(filepath.Join(dir, filepath.Base(release.Feed)))
	if err != nil {
		t.Fatal(err)
	}
	var m release.Manifest
	if err := json.Unmarshal(payload, &m); err != nil {
		t.Fatal(err)
	}
	run := func(t *testing.T, wantExit int) {
		t.Helper()
		work, err := os.MkdirTemp(root, "x-printer-update-")
		if err != nil {
			t.Fatal(err)
		}
		stage := filepath.Join(work, "app", release.Program)
		if err := os.Mkdir(filepath.Dir(stage), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(stage, next[:len(next)-1], 0700); err != nil {
			t.Fatal(err)
		}
		command := exec.CommandContext(ctx, stage, "--stage-update")
		command.Stdin = bytes.NewReader(payload)
		var stderr bytes.Buffer
		command.Stderr = &stderr
		out, err := command.Output()
		if command.ProcessState == nil || command.ProcessState.ExitCode() != wantExit {
			t.Fatalf("staging: expected exit %d, got %v %s", wantExit, err, stderr.String())
		}
		success := wantExit == 0
		got, err := os.ReadFile(stage)
		if err != nil || success && !bytes.Equal(got, next) || !success && !bytes.Equal(got, next[:len(next)-1]) {
			t.Fatal("unexpected executable after staging", err)
		}
		if success {
			var n int64
			lines := bytes.Fields(out)
			if len(lines) < 2 || json.Unmarshal(lines[len(lines)-1], &n) != nil || n != m.Size {
				t.Fatalf("bad progress %q", out)
			}
		}
	}
	t.Run("valid", func(t *testing.T) { run(t, 0) })
	t.Run("corrupt archive", func(t *testing.T) {
		f, err := os.OpenFile(filepath.Join(dir, release.Archive), os.O_WRONLY, 0)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = f.Write([]byte("invalid")); err != nil {
			t.Fatal(err)
		}
		f.Close()
		run(t, 1)
	})
	t.Run("retired archive", func(t *testing.T) {
		if err := os.Remove(filepath.Join(dir, release.Archive)); err != nil {
			t.Fatal(err)
		}
		run(t, release.ExitNotFound)
	})
}
