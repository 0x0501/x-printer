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
)

func taskXML(sid, target string) string {
	var escaped strings.Builder
	xml.EscapeText(&escaped, []byte(target))
	return fmt.Sprintf(`<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
	<RegistrationInfo><Description>X Printer tray and unattended print worker</Description></RegistrationInfo>
	<Triggers><LogonTrigger><UserId>%[1]s</UserId></LogonTrigger></Triggers>
	<Principals><Principal id="Station"><UserId>%[1]s</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
	<Settings>
		<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
		<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
		<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
		<StartWhenAvailable>true</StartWhenAvailable>
		<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
		<RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>
	</Settings>
	<Actions Context="Station"><Exec><Command>%[2]s</Command><Arguments>--background</Arguments></Exec></Actions>
</Task>`, sid, escaped.String())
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

func startupLink(path, target string, save bool) error {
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
	if !save {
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
	for key, text := range map[string]string{
		"TargetPath": target, "Arguments": "--supervise", "WorkingDirectory": filepath.Dir(target),
		"Description": "X Printer tray and unattended print worker",
	} {
		value, err := oleutil.PutProperty(shortcut, key, text)
		if err != nil {
			return err
		}
		value.Clear()
	}
	return invoke(shortcut, "Save")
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

func configureStartup(action, target string) (string, error) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := ole.CoInitializeEx(0, ole.COINIT_APARTMENTTHREADED); err != nil && hresult(err) != 1 {
		return "", err
	}
	defer ole.CoUninitialize()
	account, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return "", err
	}
	sid := account.User.Sid.String()
	name := "x-printer-" + sid
	startup, err := windows.KnownFolderPath(windows.FOLDERID_Startup, windows.KF_FLAG_CREATE)
	if err != nil {
		return "", err
	}
	path := filepath.Join(startup, "x-printer.lnk")
	_, err = os.Stat(path)
	hasLink := err == nil
	if hasLink {
		if err := startupLink(path, target, false); err != nil {
			return "", err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	service, err := automation("Schedule.Service")
	if err != nil {
		return "", err
	}
	defer service.Release()
	if err := invoke(service, "Connect"); err != nil {
		return "", err
	}
	root, err := oleutil.CallMethod(service, "GetFolder", `\`)
	if err != nil {
		return "", err
	}
	defer root.Clear()
	folder := root.ToIDispatch()
	task, err := oleutil.CallMethod(folder, "GetTask", name)
	exists := err == nil
	if exists {
		defer task.Clear()
		if err := verifyTask(task.ToIDispatch(), target); err != nil {
			return "", err
		}
	} else if hresult(err) != 0x80070002 {
		return "", fmt.Errorf("looking up the scheduled task: %w", err)
	}
	switch action {
	case "install":
		const createOrUpdate, interactive = 6, 3
		err := invoke(folder, "RegisterTask", name, taskXML(sid, target), createOrUpdate, sid, nil, interactive)
		if err != nil {
			if exists || hresult(err) != 0x80070005 {
				return "", fmt.Errorf("registering the logon task: %w", err)
			}
			return "Installed a per-user Startup shortcut because Task Scheduler denied registration (0x80070005).", startupLink(path, target, true)
		}
		if hasLink {
			err = os.Remove(path)
		}
		return "Installed a per-user scheduled task.", err
	case "start":
		if exists {
			return "", invoke(task.ToIDispatch(), "Run", nil)
		}
		if hasLink {
			return "supervise", nil
		}
		return "", errors.New("run --install to repair the installation")
	case "uninstall":
		if exists {
			if err := invoke(folder, "DeleteTask", name, 0); err != nil {
				return "", err
			}
		}
		if hasLink {
			err = os.Remove(path)
		}
		return "Removed automatic startup. Print history and settings were retained.", err
	}
	return "", errors.New("unknown installation action")
}
