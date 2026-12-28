package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"x-printer/internal/release"

	"github.com/egoist/mygo"
	"golang.org/x/sys/windows"
)

var releaseVersion, updateRoot, updateKey string

type updateFeed struct {
	root, server, version, key string
}

func currentFeed() updateFeed {
	return updateFeed{updateRoot, releaseOrigin, releaseVersion, updateKey}
}

func (feed updateFeed) check(ctx context.Context) (release.Manifest, error) {
	var m release.Manifest
	if feed.root == "" || feed.version == "" {
		return m, mygo.ErrUpdatesDisabled
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	body, err := release.Request(ctx, feed.root+release.Feed)
	if err != nil {
		return m, err
	}
	defer body.Close()
	data, err := io.ReadAll(io.LimitReader(body, 65537))
	if err != nil {
		return m, err
	}
	if len(data) > 65536 || json.Unmarshal(data, &m) != nil {
		return release.Manifest{}, release.ErrInvalid
	}
	newer, err := m.Check(feed.root, feed.server, feed.version, feed.key)
	if !newer || err != nil {
		return release.Manifest{}, err
	}
	return m, nil
}

func unpackUpdater(path string) error {
	resource, err := windows.FindResource(0, windows.ResourceID(release.HelperResource), windows.RT_RCDATA)
	if err != nil {
		return err
	}
	data, err := windows.LoadResourceData(0, resource)
	if err != nil {
		return err
	}
	gz, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		return err
	}
	defer gz.Close()
	file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0700)
	if err != nil {
		return err
	}
	_, err = io.Copy(file, gz)
	return errors.Join(err, file.Close())
}

func downloadUpdate(ctx context.Context, work string, m release.Manifest, progress func(int64)) (string, error) {
	dir := filepath.Join(work, "app")
	if err := os.Mkdir(dir, 0700); err != nil {
		return "", err
	}
	helper := filepath.Join(dir, release.Program)
	if err := unpackUpdater(helper); err != nil {
		return "", err
	}
	data, err := json.Marshal(m)
	if err != nil {
		return "", err
	}
	child := exec.CommandContext(ctx, helper, "--stage-update")
	child.Stdin = bytes.NewReader(data)
	var detail bytes.Buffer
	child.Stderr = &detail
	output, err := child.StdoutPipe()
	if err != nil {
		return "", err
	}
	if err := child.Start(); err != nil {
		return "", err
	}
	decoder := json.NewDecoder(output)
	var n int64
	var readErr error
	timer := time.AfterFunc(60*time.Second, func() { _ = child.Process.Kill() })
	defer timer.Stop()
	for {
		var next int64
		readErr = decoder.Decode(&next)
		if errors.Is(readErr, io.EOF) {
			readErr = nil
			break
		}
		if readErr != nil || next < n || next > m.Size {
			_ = child.Process.Kill()
			readErr = release.ErrInvalid
			break
		}
		timer.Reset(60 * time.Second)
		n = next
		progress(n)
	}
	if err := child.Wait(); err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) && exit.ExitCode() == release.ExitNotFound {
			return "", release.ErrNotFound
		}
		if n == m.Size {
			return "", fmt.Errorf("%w: %v: %s", release.ErrInvalid, err, detail.String())
		}
		return "", fmt.Errorf("staging update: %w: %s", err, detail.String())
	}
	if readErr != nil || n != m.Size {
		return "", release.ErrInvalid
	}
	return helper, nil
}

// Keep the verified file open without write/delete sharing through UAC and copying.
func verifiedInstaller(path string, m release.Manifest) (*os.File, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	handle, err := windows.CreateFile(name, windows.GENERIC_READ, windows.FILE_SHARE_READ, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(handle), path)
	hash := sha256.New()
	n, err := io.Copy(hash, io.LimitReader(file, m.InstallerSize+1))
	if err != nil || n != m.InstallerSize || fmt.Sprintf("%x", hash.Sum(nil)) != m.SHA256 {
		file.Close()
		return nil, release.ErrInvalid
	}
	return file, nil
}
