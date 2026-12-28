// Package release defines the stable Windows x64 feed shared by the client and publisher.
package release

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
)

const (
	ID             = "app.xprinter.desktop"
	Platform       = "windows-amd64"
	Feed           = "windows/update-windows-amd64.json"
	Archive        = "x-printer.tar.gz"
	Program        = "x-printer.exe"
	HelperResource = 102
)

type Manifest struct {
	Version       string `json:"version"`
	Date          string `json:"date"`
	URL           string `json:"url"`
	Size          int64  `json:"size"`
	Signature2    string `json:"signature2"`
	Server        string `json:"server"`
	Installer     string `json:"installer"`
	SHA256        string `json:"installerSha256"`
	InstallerSize int64  `json:"installerSize"`
	Signature     string `json:"manifestSignature,omitempty"`
}

func Directory(root, version string) string {
	return root + "windows/v" + version + "/"
}

// Version uses the three 16-bit numeric fields of a stable Windows release.
func Version(value string) (uint64, error) {
	fields := strings.Split(value, ".")
	var n uint64
	for _, field := range fields {
		part, err := strconv.ParseUint(field, 10, 16)
		if len(fields) != 3 || err != nil || strconv.FormatUint(part, 10) != field {
			return 0, errors.New("expected a stable version such as 1.2.3")
		}
		n = n<<16 | part
	}
	return n, nil
}

func PublicKey(encoded string) (ed25519.PublicKey, error) {
	key, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil || len(key) != ed25519.PublicKeySize {
		return nil, errors.New("invalid update public key")
	}
	return key, nil
}

// Bind the server and standalone installer to the same release as MyGo's archive.
func (m Manifest) Statement() []byte {
	m.Signature = ""
	data, _ := json.Marshal(m)
	return append([]byte(ID+" "+Platform+" manifest v1\n"), data...)
}

var ErrInvalid = errors.New("invalid or untrusted Windows update")

func (m Manifest) Check(root, server, current, public string) (bool, error) {
	key, err := PublicKey(public)
	if err != nil {
		return false, err
	}
	sig, err := base64.StdEncoding.DecodeString(m.Signature)
	if err != nil || !ed25519.Verify(key, m.Statement(), sig) {
		return false, ErrInvalid
	}
	latest, err := Version(m.Version)
	if err != nil {
		return false, ErrInvalid
	}
	installed, err := Version(current)
	if err != nil {
		return false, err
	}
	dir := Directory(root, m.Version)
	hash, err := hex.DecodeString(m.SHA256)
	if err != nil || len(hash) != 32 || m.Server != server || m.URL != dir+Archive || m.Installer != dir+Program ||
		m.Signature2 == "" || m.Size <= 0 || m.Size > 1<<30 || m.InstallerSize <= 0 || m.InstallerSize > 1<<30 {
		return false, ErrInvalid
	}
	return latest > installed, nil
}
