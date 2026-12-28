package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"

	"x-printer/internal/release"

	"github.com/egoist/mygo"
)

var releaseVersion, updateRoot, updateKey, releaseOrigin string

func main() {
	program, err := os.Executable()
	if err != nil {
		log.Fatal(err)
	}
	if err := stageUpdate(program); err != nil {
		if errors.Is(err, release.ErrNotFound) {
			os.Exit(release.ExitNotFound)
		}
		log.Fatal(err)
	}
}

// Pin the checked manifest through user approval, even if another tag is published.
type pinnedSource struct{ m release.Manifest }

func (s pinnedSource) Manifest(context.Context, bool) (io.ReadCloser, error) {
	data, err := json.Marshal(s.m)
	return io.NopCloser(bytes.NewReader(data)), err
}

func (s pinnedSource) Open(ctx context.Context, address string) (io.ReadCloser, error) {
	if address != s.m.URL {
		return nil, release.ErrInvalid
	}
	return release.Request(ctx, address)
}

// MyGo installs into its own executable directory. Run this in an isolated
// copy so it never needs write access to Program Files or the user's Downloads.
func stageUpdate(program string) error {
	dir := filepath.Dir(program)
	if filepath.Base(dir) != "app" || !strings.HasPrefix(filepath.Base(filepath.Dir(dir)), "x-printer-update-") ||
		filepath.Base(program) != release.Program || updateRoot == "" {
		return errors.New("invalid staging directory")
	}
	var m release.Manifest
	if err := json.NewDecoder(io.LimitReader(os.Stdin, 65536)).Decode(&m); err != nil {
		return err
	}
	newer, err := m.Check(updateRoot, releaseOrigin, releaseVersion, updateKey)
	if err != nil || !newer {
		return release.ErrInvalid
	}
	mygo.App.SetVersion(releaseVersion)
	mygo.Updater.SetSource(pinnedSource{m})
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	defer cancel()
	up, err := mygo.Updater.Check(ctx)
	if err != nil {
		return err
	}
	if up == nil || up.Version != m.Version {
		return release.ErrInvalid
	}
	encoder := json.NewEncoder(os.Stdout)
	var last time.Time
	return up.Install(ctx, func(n, total int64) {
		if n == total || time.Since(last) >= 100*time.Millisecond {
			last = time.Now()
			if encoder.Encode(n) != nil {
				cancel()
			}
		}
	})
}
