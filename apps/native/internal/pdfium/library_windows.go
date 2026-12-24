package pdfium

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
)

func unpack(directory string) error {
	resource, err := windows.FindResource(0, windows.ResourceID(ResourceID), windows.RT_RCDATA)
	if err != nil {
		return fmt.Errorf("missing PDFium resource (run ./cmd/build -resources): %w", err)
	}
	data, err := windows.LoadResourceData(0, resource)
	if err != nil {
		return err
	}
	if err := VerifyArchive(data); err != nil {
		return err
	}
	stream, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		return err
	}
	defer stream.Close()
	if err := os.MkdirAll(directory, 0700); err != nil {
		return err
	}
	root, err := os.OpenRoot(directory)
	if err != nil {
		return err
	}
	defer root.Close()
	archive := tar.NewReader(stream)
	var dll []byte
	var notices bytes.Buffer
	for {
		entry, err := archive.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
		switch {
		case entry.Name == "bin/pdfium.dll":
			dll, err = io.ReadAll(archive)
		case entry.Name == "LICENSE" || strings.HasPrefix(entry.Name, "licenses/") && entry.Typeflag == tar.TypeReg:
			fmt.Fprintf(&notices, "\n--- %s ---\n", entry.Name)
			_, err = io.Copy(&notices, archive)
		}
		if err != nil {
			return err
		}
	}
	if fmt.Sprintf("%x", sha256.Sum256(dll)) != dllSHA || notices.Len() == 0 {
		return errors.New("invalid embedded PDFium package")
	}
	if err := install(root, "LICENSES.txt", notices.Bytes()); err != nil {
		return err
	}
	return install(root, "pdfium.dll", dll)
}

func install(root *os.Root, name string, data []byte) error {
	temp := "install-" + rand.Text() + ".tmp"
	file, err := root.OpenFile(temp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer root.Remove(temp)
	_, err = file.Write(data)
	if err = errors.Join(err, file.Close()); err != nil {
		return err
	}
	return root.Rename(temp, name)
}

func verifiedDLL(path string) (*os.File, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	handle, err := windows.CreateFile(name, windows.GENERIC_READ, windows.FILE_SHARE_READ, nil,
		windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(handle), path)
	hash := sha256.New()
	if _, err := io.Copy(hash, io.LimitReader(file, 32<<20)); err != nil || fmt.Sprintf("%x", hash.Sum(nil)) != dllSHA {
		file.Close()
		return nil, errors.New("PDFium DLL checksum mismatch")
	}
	return file, nil
}

func loadLibrary(directory string) (*windows.DLL, error) {
	path := filepath.Join(directory, "pdfium.dll")
	file, err := verifiedDLL(path)
	if err != nil {
		installErr := unpack(directory)
		file, err = verifiedDLL(path)
		if err != nil {
			return nil, errors.Join(installErr, err)
		}
	}
	defer file.Close()
	handle, err := windows.LoadLibraryEx(path, 0, windows.LOAD_LIBRARY_SEARCH_SYSTEM32)
	if err != nil {
		return nil, fmt.Errorf("loading pdfium.dll: %w", err)
	}
	return &windows.DLL{Name: path, Handle: handle}, nil
}
