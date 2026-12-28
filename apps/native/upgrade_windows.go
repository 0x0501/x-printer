package main

import (
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unsafe"

	"x-printer/internal/release"

	"golang.org/x/sys/windows"
)

func previousProgram(target string, pid int) string {
	return filepath.Join(filepath.Dir(target), fmt.Sprintf(".%s.old-%d", filepath.Base(target), pid))
}

// A running Windows image can be renamed but cannot be overwritten. Keep it
// until both the executable and (if present) the new service are ready.
func replaceProgram(source, target string, finish func() error) error {
	backup := previousProgram(target, os.Getpid())
	err := retryAfterStop(func() error {
		return windows.MoveFile(windows.StringToUTF16Ptr(target), windows.StringToUTF16Ptr(backup))
	})
	if err != nil {
		return err
	}
	if err := copyExecutable(source, target); err != nil {
		return errors.Join(err, os.Rename(backup, target))
	}
	if err := finish(); err != nil {
		return errors.Join(err, retryAfterStop(func() error { return os.Rename(backup, target) }))
	}
	// The new tray process removes its predecessor. A locked Program Files
	// image may need administrator rights, so also schedule its cleanup.
	if err := os.Remove(backup); err != nil && windows.GetCurrentProcessToken().IsElevated() {
		if err := windows.MoveFileEx(windows.StringToUTF16Ptr(backup), nil, windows.MOVEFILE_DELAY_UNTIL_REBOOT); err != nil {
			log.Printf("Removing previous program: %v", err)
		}
	}
	return nil
}

func programVersion(path string) (uint64, error) {
	for _, p := range []string{filepath.Dir(path), path} {
		attrs, err := windows.GetFileAttributes(windows.StringToUTF16Ptr(p))
		if err != nil {
			return 0, err
		}
		if attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			return 0, errors.New("invalid X Printer installation path")
		}
	}
	size, err := windows.GetFileVersionInfoSize(path, nil)
	if err != nil || size == 0 || size > 1<<20 {
		return 0, errors.New("missing X Printer version information")
	}
	data := make([]byte, size)
	block := unsafe.Pointer(&data[0])
	if err := windows.GetFileVersionInfo(path, 0, size, block); err != nil {
		return 0, err
	}
	var value *uint16
	var length uint32
	if err := windows.VerQueryValue(block, `\StringFileInfo\040904b0\ProductName`, unsafe.Pointer(&value), &length); err != nil {
		return 0, err
	}
	if windows.UTF16ToString(unsafe.Slice(value, length)) != appName {
		return 0, errors.New("another application owns the installed file")
	}
	var fixed *windows.VS_FIXEDFILEINFO
	if err := windows.VerQueryValue(block, `\`, unsafe.Pointer(&fixed), &length); err != nil {
		return 0, err
	}
	if fixed == nil || uintptr(length) < unsafe.Sizeof(*fixed) || fixed.Signature != 0xfeef04bd {
		return 0, errors.New("invalid X Printer version information")
	}
	return uint64(fixed.FileVersionMS)<<32 | uint64(fixed.FileVersionLS), nil
}

func (setup serviceSetup) needsUpdate(version uint64, required bool) (bool, error) {
	current, err := programVersion(setup.target)
	if !required && errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if required && current > version {
		return false, errors.New("the installed X Printer version is newer")
	}
	return required || current < version, nil
}

func (setup serviceSetup) waitRemoved() error {
	deadline := time.Now().Add(10 * time.Second)
	for {
		installed, _, err := setup.inspect()
		if err == nil && !installed {
			return nil
		}
		if err != nil && !errors.Is(err, windows.ERROR_SERVICE_MARKED_FOR_DELETE) {
			return err
		}
		if time.Now().After(deadline) {
			return errors.New("waiting for Windows to release the previous service")
		}
		time.Sleep(150 * time.Millisecond)
	}
}

// Only the fixed Program Files target and our LocalService registration can be
// changed by this elevated entry point. The station data and HKCU stay intact.
func (setup serviceSetup) upgrade(program, user string, service bool) error {
	if !windows.GetCurrentProcessToken().IsElevated() {
		return windows.ERROR_ELEVATION_REQUIRED
	}
	installed, _, err := setup.inspect()
	if err != nil {
		return err
	}
	if installed != service || strings.EqualFold(program, setup.target) {
		return errors.New("installation changed during update")
	}
	version, err := programVersion(program)
	if err != nil {
		return err
	}
	if _, err := setup.needsUpdate(version, true); err != nil {
		return err
	}
	if !service {
		return replaceProgram(program, setup.target, func() error { return nil })
	}
	if err := setup.administer(program, "--remove-service", user); err != nil {
		return err
	}
	if err := setup.waitRemoved(); err != nil {
		return err
	}
	err = replaceProgram(program, setup.target, func() error {
		return setup.administer(setup.target, "--install-service", user)
	})
	if err != nil {
		// A failed CreateService/Start may have left a pending deletion.
		if waitErr := setup.waitRemoved(); waitErr != nil {
			return errors.Join(err, waitErr)
		}
		return errors.Join(err, setup.administer(setup.target, "--install-service", user))
	}
	return nil
}

func (control *backgroundControl) installUpdate(source string, version string) error {
	expected, err := release.Version(version)
	actual, readErr := programVersion(source)
	if err != nil || readErr != nil || actual != expected<<16 {
		return errors.Join(release.ErrInvalid, readErr)
	}
	setup := control.setup
	service, _, err := setup.inspect()
	if err != nil {
		return err
	}
	if service != control.active {
		return errors.New("background printing changed during update")
	}
	runningInstalled := strings.EqualFold(control.program, setup.target)
	upgradeInstalled, err := setup.needsUpdate(actual, service || runningInstalled)
	if err != nil {
		return err
	}
	updateInstalled := func() error {
		if !upgradeInstalled {
			return nil
		}
		user, err := windows.GetCurrentProcessToken().GetTokenUser()
		if err != nil {
			return err
		}
		action := "--upgrade-installed"
		if service {
			action = "--upgrade-service"
		}
		return elevatedSetup(source, action, user.User.Sid.String())
	}
	if runningInstalled {
		return updateInstalled()
	}
	return replaceProgram(source, control.program, updateInstalled)
}
