package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"x-printer/internal/origin"
	"x-printer/internal/release"
)

type buildConfig struct {
	server, version, root, public string
}

func configuration() (buildConfig, error) {
	var c buildConfig
	server, err := origin.Parse(os.Getenv("X_PRINTER_URL"))
	if err != nil {
		return c, fmt.Errorf("set X_PRINTER_URL: %w", err)
	}
	c.server = server.String()
	version, tagged := strings.CutPrefix(os.Getenv("GITHUB_REF"), "refs/tags/win-v")
	if !tagged {
		return c, nil
	}
	if _, err := release.Version(version); err != nil {
		return c, err
	}
	root, err := origin.Parse(os.Getenv("X_PRINTER_UPDATE_URL"))
	if err != nil || root.Scheme != "https" {
		return c, errors.New("set X_PRINTER_UPDATE_URL to the HTTPS origin of the public R2 domain")
	}
	c.version, c.root, c.public = version, root.String(), os.Getenv("X_PRINTER_UPDATE_PUBLIC_KEY")
	_, err = release.PublicKey(c.public)
	return c, err
}

func (c buildConfig) flags(helper bool) string {
	flags := "-H windowsgui -s -w -X main.releaseOrigin=" + c.server
	if c.version == "" {
		return flags
	}
	flags += " -X main.releaseVersion=" + c.version + " -X main.updateRoot=" + c.root + " -X main.updateKey=" + c.public
	args := []string{"production=1", "packageIdentifier=" + release.ID, "packageVersion=" + c.version}
	if helper {
		args = append(args, "packageUpdateTarget="+release.Platform, "packageUpdateFeed="+c.root+release.Feed, "packageUpdateKey="+c.public)
	}
	for _, arg := range args {
		flags += " -X github.com/egoist/mygo." + arg
	}
	return flags
}

// Keep MyGo's directory replacement and leftover cleanup out of the tray
// executable, which can live in a shared folder such as Downloads.
func (c buildConfig) updater() ([]byte, error) {
	dir, err := os.MkdirTemp("", "x-printer-build-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	path := filepath.Join(dir, "updater.exe")
	cmd := exec.Command("go", "build", "-mod=readonly", "-trimpath", "-tags", "mygo_noinspector", "-ldflags="+c.flags(true), "-o", path, "x-printer/cmd/update")
	cmd.Env = append(os.Environ(), "CGO_ENABLED=0", "GOOS=windows", "GOARCH=amd64")
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		return nil, err
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var data bytes.Buffer
	gz := gzip.NewWriter(&data)
	if _, err := io.Copy(gz, f); err != nil {
		return nil, err
	}
	if err := gz.Close(); err != nil {
		return nil, err
	}
	return data.Bytes(), nil
}

func (c buildConfig) publishFiles(dir, private string) error {
	key, err := base64.StdEncoding.DecodeString(strings.TrimSpace(private))
	if err != nil || len(key) != ed25519.PrivateKeySize || !bytes.Equal(key, ed25519.NewKeyFromSeed(key[:ed25519.SeedSize])) ||
		base64.StdEncoding.EncodeToString(key[ed25519.SeedSize:]) != c.public {
		return errors.New("MYGO_UPDATER_PRIVATE_KEY does not match the embedded public key")
	}
	exe, err := os.Open(filepath.Join(dir, release.Program))
	if err != nil {
		return err
	}
	defer exe.Close()
	info, err := exe.Stat()
	if err != nil {
		return err
	}
	archive, err := os.Create(filepath.Join(dir, release.Archive))
	if err != nil {
		return err
	}
	defer archive.Close()
	digest, program := sha256.New(), sha256.New()
	gz := gzip.NewWriter(io.MultiWriter(archive, digest))
	tarball := tar.NewWriter(gz)
	if err := tarball.WriteHeader(&tar.Header{Name: release.Program, Mode: 0755, Size: info.Size()}); err != nil {
		return err
	}
	if _, err := io.Copy(io.MultiWriter(tarball, program), exe); err != nil {
		return err
	}
	if err := errors.Join(tarball.Close(), gz.Close()); err != nil {
		return err
	}
	size, err := archive.Seek(0, io.SeekCurrent)
	if err != nil {
		return err
	}
	base := release.Directory(c.root, c.version)
	m := release.Manifest{
		Version: c.version, Date: time.Now().UTC().Format(time.RFC3339), Server: c.server,
		URL: base + release.Archive, Size: size, Installer: base + release.Program, InstallerSize: info.Size(), SHA256: fmt.Sprintf("%x", program.Sum(nil)),
	}
	sign := func(data []byte) string { return base64.StdEncoding.EncodeToString(ed25519.Sign(key, data)) }
	// MyGo beta.13 signs the app, target and version along with the archive digest.
	m.Signature2 = sign(fmt.Appendf(nil, "mygo-update-file-2\napp %s\nkind archive\ntarget %s\nversion %s\nfrom \nsha256 %x\n", release.ID, release.Platform, c.version, digest.Sum(nil)))
	m.Signature = sign(m.Statement())
	if _, err := m.Check(c.root, c.server, c.version, c.public); err != nil {
		return err
	}
	data, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, filepath.Base(release.Feed)), append(data, '\n'), 0644)
}
