package main

import (
	"encoding/xml"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/go-ole/go-ole"
	"github.com/go-ole/go-ole/oleutil"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

func (setup serviceSetup) trayStartup(enable bool) error {
	key, _, err := registry.CreateKey(registry.CURRENT_USER, `Software\Microsoft\Windows\CurrentVersion\Run`, registry.QUERY_VALUE|registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer key.Close()
	command := windows.ComposeCommandLine([]string{setup.target, "--background"})
	current, _, err := key.GetStringValue(setup.title)
	if err == nil {
		if !strings.EqualFold(command, current) {
			return errors.New("a different application owns the tray startup entry")
		}
		if !enable {
			return key.DeleteValue(setup.title)
		}
		return nil
	}
	if !errors.Is(err, registry.ErrNotExist) {
		return err
	}
	if enable {
		return key.SetStringValue(setup.title, command)
	}
	return nil
}

func hresult(err error) uint32 {
	var failure *ole.OleError
	if !errors.As(err, &failure) {
		return 0
	}
	if info, ok := failure.SubError().(ole.EXCEPINFO); ok && info.SCODE() != 0 {
		return info.SCODE()
	}
	return uint32(failure.Code())
}

func automation(name string) (*ole.IDispatch, error) {
	object, err := oleutil.CreateObject(name)
	if err != nil {
		return nil, err
	}
	defer object.Release()
	return object.QueryInterface(ole.IID_IDispatch)
}

func invoke(object *ole.IDispatch, method string, args ...any) error {
	value, err := oleutil.CallMethod(object, method, args...)
	if value != nil {
		value.Clear()
	}
	return err
}

func property(object *ole.IDispatch, name string) (string, error) {
	value, err := oleutil.GetProperty(object, name)
	if err != nil {
		return "", err
	}
	defer value.Clear()
	return value.ToString(), nil
}

func verifyStartupLink(path, target string) error {
	shell, err := automation("WScript.Shell")
	if err != nil {
		return err
	}
	defer shell.Release()
	link, err := oleutil.CallMethod(shell, "CreateShortcut", path)
	if err != nil {
		return err
	}
	defer link.Clear()
	shortcut := link.ToIDispatch()
	program, err := property(shortcut, "TargetPath")
	if err != nil {
		return err
	}
	args, err := property(shortcut, "Arguments")
	if err != nil {
		return err
	}
	if !strings.EqualFold(program, target) || args != "--supervise" {
		return errors.New("a different application owns the startup shortcut")
	}
	return nil
}

func verifyTask(task *ole.IDispatch, target string) error {
	document, err := property(task, "Xml")
	if err != nil {
		return err
	}
	var definition struct {
		Actions struct {
			Items []struct {
				XMLName            xml.Name
				Command, Arguments string
			} `xml:",any"`
		}
	}
	if _, body, found := strings.Cut(document, "?>"); found {
		document = body
	}
	if err := xml.Unmarshal([]byte(document), &definition); err != nil {
		return err
	}
	items := definition.Actions.Items
	if len(items) != 1 || items[0].XMLName.Local != "Exec" || !strings.EqualFold(items[0].Command, target) || items[0].Arguments != "--background" {
		return errors.New("a different application owns the scheduled task")
	}
	return nil
}

func removeLegacyStartup(target string) error {
	if _, err := os.Stat(target); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := ole.CoInitializeEx(0, ole.COINIT_APARTMENTTHREADED); err != nil && hresult(err) != 1 {
		return err
	}
	defer ole.CoUninitialize()
	account, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return err
	}
	sid := account.User.Sid.String()
	name := "x-printer-" + sid
	startup, err := windows.KnownFolderPath(windows.FOLDERID_Startup, windows.KF_FLAG_CREATE)
	if err != nil {
		return err
	}
	path := filepath.Join(startup, "x-printer.lnk")
	_, err = os.Stat(path)
	hasLink := err == nil
	if hasLink {
		if err := verifyStartupLink(path, target); err != nil {
			return err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	service, err := automation("Schedule.Service")
	if err != nil {
		return err
	}
	defer service.Release()
	if err := invoke(service, "Connect"); err != nil {
		return err
	}
	root, err := oleutil.CallMethod(service, "GetFolder", `\`)
	if err != nil {
		return err
	}
	defer root.Clear()
	folder := root.ToIDispatch()
	task, err := oleutil.CallMethod(folder, "GetTask", name)
	if err == nil {
		defer task.Clear()
		if err := verifyTask(task.ToIDispatch(), target); err != nil {
			return err
		}
		if err := invoke(folder, "DeleteTask", name, 0); err != nil {
			return err
		}
	} else if hresult(err) != 0x80070002 {
		return fmt.Errorf("looking up the scheduled task: %w", err)
	}
	if hasLink {
		return os.Remove(path)
	}
	return nil
}
