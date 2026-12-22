package main

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

const serviceAccount = `NT AUTHORITY\LocalService`

type serviceSetup struct {
	name, title, target, database string
	simulated                     bool
}

func newServiceSetup(simulated bool) (serviceSetup, error) {
	programs, err := windows.KnownFolderPath(windows.FOLDERID_ProgramFiles, 0)
	if err != nil {
		return serviceSetup{}, err
	}
	data, err := windows.KnownFolderPath(windows.FOLDERID_ProgramData, 0)
	if err != nil {
		return serviceSetup{}, err
	}
	setup := serviceSetup{name: "XPrinter", title: appName, simulated: simulated}
	if simulated {
		setup.name, setup.title = "XPrinterSimulator", appName+" Simulator"
	} else if releaseOrigin == "" {
		setup.name, setup.title = "XPrinterDev", appName+" Dev"
	}
	setup.target = filepath.Join(programs, setup.title, "x-printer.exe")
	setup.database = filepath.Join(data, setup.name, stationDatabase)
	return setup, nil
}

func (setup serviceSetup) owns(configuration mgr.Config) bool {
	args, err := windows.DecomposeCommandLine(configuration.BinaryPathName)
	return err == nil && len(args) == 2 && strings.EqualFold(args[0], setup.target) &&
		args[1] == "--service" && strings.EqualFold(configuration.ServiceStartName, serviceAccount)
}

func (setup serviceSetup) inspect() (installed, running bool, err error) {
	manager, err := windows.OpenSCManager(nil, nil, windows.SC_MANAGER_CONNECT)
	if err != nil {
		return false, false, err
	}
	defer windows.CloseServiceHandle(manager)
	handle, err := windows.OpenService(manager, windows.StringToUTF16Ptr(setup.name), windows.SERVICE_QUERY_CONFIG|windows.SERVICE_QUERY_STATUS)
	if errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
		return false, false, nil
	}
	if err != nil {
		return false, false, err
	}
	service := &mgr.Service{Name: setup.name, Handle: handle}
	defer service.Close()
	configuration, err := service.Config()
	if err != nil {
		return false, false, err
	}
	if !setup.owns(configuration) {
		return false, false, errors.New("another application owns the service name")
	}
	state, err := service.Query()
	return true, state.State == svc.Running && configuration.StartType == mgr.StartAutomatic, err
}

func verifyDataDirectory(directory string) error {
	attributes, err := windows.GetFileAttributes(windows.StringToUTF16Ptr(directory))
	if err != nil {
		return err
	}
	if attributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || attributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
		return errors.New("invalid service data directory")
	}
	security, err := windows.GetNamedSecurityInfo(directory, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return err
	}
	owner, _, err := security.Owner()
	if err != nil || owner == nil || !owner.IsWellKnown(windows.WinBuiltinAdministratorsSid) {
		return errors.New("service directory must be owned by Administrators")
	}
	control, _, err := security.Control()
	if err != nil || control&windows.SE_DACL_PROTECTED == 0 {
		return errors.New("service directory must have a protected access list")
	}
	return nil
}

func dataSecurity(user, service string) (*windows.SECURITY_DESCRIPTOR, error) {
	access := "O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"
	for _, sid := range []string{user, service} {
		access += "(A;;0x1201bf;;;" + sid + ")(A;OICIIO;0x1301bf;;;" + sid + ")"
	}
	return windows.SecurityDescriptorFromString(access)
}

func prepareServiceData(directory, name, user string) error {
	serviceSID, _, _, err := windows.LookupSID("", `NT SERVICE\`+name)
	if err != nil {
		return err
	}
	security, err := dataSecurity(user, serviceSID.String())
	if err != nil {
		return err
	}
	attributes := windows.SecurityAttributes{SecurityDescriptor: security}
	attributes.Length = uint32(unsafe.Sizeof(attributes))
	err = windows.CreateDirectory(windows.StringToUTF16Ptr(directory), &attributes)
	if err != nil && !errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
		return err
	}
	return verifyDataDirectory(directory)
}

func sameExecutable(program, target string) bool {
	if strings.EqualFold(program, target) {
		return true
	}
	var checksums [2]string
	for index, path := range []string{program, target} {
		file, err := os.Open(path)
		if err != nil {
			return false
		}
		hash := sha256.New()
		_, err = io.Copy(hash, file)
		file.Close()
		if err != nil {
			return false
		}
		checksums[index] = string(hash.Sum(nil))
	}
	return checksums[0] == checksums[1]
}

func copyExecutable(program, target string) error {
	if sameExecutable(program, target) {
		return nil
	}
	source, err := os.Open(program)
	if err != nil {
		return err
	}
	defer source.Close()
	staged, err := os.CreateTemp(filepath.Dir(target), "install-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(staged.Name())
	_, err = io.Copy(staged, source)
	if err == nil {
		err = staged.Sync()
	}
	if err = errors.Join(err, staged.Close()); err != nil {
		return err
	}
	return retryAfterStop(func() error { return os.Rename(staged.Name(), target) })
}

func retryAfterStop(operation func() error) error {
	deadline := time.Now().Add(3 * time.Second)
	for {
		err := operation()
		if time.Now().After(deadline) || (!errors.Is(err, windows.ERROR_ACCESS_DENIED) && !errors.Is(err, windows.ERROR_SHARING_VIOLATION)) {
			return err
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func waitService(service *mgr.Service, want svc.State) error {
	deadline := time.Now().Add(35 * time.Second)
	for time.Now().Before(deadline) {
		state, err := service.Query()
		if err != nil || state.State == want {
			return err
		}
		if want == svc.Running && state.State == svc.Stopped {
			return fmt.Errorf("service startup failed (%d, %d)", state.Win32ExitCode, state.ServiceSpecificExitCode)
		}
		time.Sleep(150 * time.Millisecond)
	}
	return errors.New("timed out waiting for the print service")
}

func (setup serviceSetup) administer(program, action, user string) (result error) {
	if !windows.GetCurrentProcessToken().IsElevated() {
		return windows.ERROR_ELEVATION_REQUIRED
	}
	if action == "--uninstall-service" && strings.EqualFold(program, setup.target) {
		return errors.New("run --uninstall from the downloaded copy")
	}
	if action != "--remove-service" && action != "--install-service" && action != "--uninstall-service" {
		return errors.New("unknown service operation")
	}
	sid, err := windows.StringToSid(user)
	if err != nil || sid.String() != user {
		return errors.New("invalid station owner")
	}
	manager, err := mgr.Connect()
	if err != nil {
		return err
	}
	defer manager.Disconnect()
	service, err := manager.OpenService(setup.name)
	if err == nil {
		defer service.Close()
		current, err := service.Config()
		if err != nil {
			return err
		}
		if !setup.owns(current) {
			return errors.New("refusing to change another application's service")
		}
		state, err := service.Query()
		if err != nil {
			return err
		}
		if state.State == svc.StartPending {
			if err := waitService(service, svc.Running); err != nil {
				return err
			}
		}
		if state.State != svc.StopPending && state.State != svc.Stopped {
			if _, err := service.Control(svc.Stop); err != nil && !errors.Is(err, windows.ERROR_SERVICE_NOT_ACTIVE) {
				return err
			}
		}
		if err := waitService(service, svc.Stopped); err != nil {
			return err
		}
		if action == "--install-service" && state.State == svc.Running {
			defer func() {
				if result != nil {
					_ = service.Start()
				}
			}()
		}
	} else if !errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
		return err
	}
	if action == "--remove-service" || action == "--uninstall-service" {
		if service != nil {
			if err := service.Delete(); err != nil {
				return err
			}
		}
		if action == "--uninstall-service" && (service != nil || sameExecutable(program, setup.target)) {
			return retryAfterStop(func() error { return os.Remove(setup.target) })
		}
		return nil
	}
	directory := filepath.Dir(setup.target)
	if err := os.MkdirAll(directory, 0755); err != nil {
		return err
	}
	if info, err := os.Lstat(directory); err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return errors.New("invalid service program directory")
	}
	if err := copyExecutable(program, setup.target); err != nil {
		return err
	}
	configuration := mgr.Config{
		DisplayName: setup.title, Description: "Receives and prints X Printer jobs before sign-in.",
		StartType: mgr.StartAutomatic, ServiceType: windows.SERVICE_WIN32_OWN_PROCESS,
		ServiceStartName: serviceAccount, SidType: windows.SERVICE_SID_TYPE_UNRESTRICTED,
		ErrorControl: mgr.ErrorNormal, Dependencies: []string{"Spooler"},
	}
	if service == nil {
		service, err = manager.CreateService(setup.name, setup.target, configuration, "--service")
		if err != nil {
			return err
		}
		defer service.Close()
		defer func() {
			if result != nil {
				service.Delete()
			}
		}()
	} else {
		configuration.BinaryPathName = windows.ComposeCommandLine([]string{setup.target, "--service"})
		if err := service.UpdateConfig(configuration); err != nil {
			return err
		}
	}
	if err := prepareServiceData(filepath.Dir(setup.database), setup.name, user); err != nil {
		return err
	}
	if err := service.SetRecoveryActions([]mgr.RecoveryAction{
		{Type: mgr.ServiceRestart, Delay: 5 * time.Second},
		{Type: mgr.ServiceRestart, Delay: time.Minute},
	}, 86400); err != nil {
		return err
	}
	if err := service.SetRecoveryActionsOnNonCrashFailures(true); err != nil {
		return err
	}
	if err := service.Start(); err != nil {
		return err
	}
	return waitService(service, svc.Running)
}

func hasAppName(path string) bool {
	size, err := windows.GetFileVersionInfoSize(path, nil)
	if err != nil || size == 0 {
		return false
	}
	data := make([]byte, size)
	block := unsafe.Pointer(&data[0])
	if err := windows.GetFileVersionInfo(path, 0, size, block); err != nil {
		return false
	}
	var value *uint16
	var length uint32
	if err := windows.VerQueryValue(block, `\StringFileInfo\040904b0\FileDescription`, unsafe.Pointer(&value), &length); err != nil {
		return false
	}
	return windows.UTF16ToString(unsafe.Slice(value, length)) == appName
}

func (setup serviceSetup) needsUpdate(program string) bool {
	if releaseOrigin != "" {
		return !sameExecutable(program, setup.target)
	}
	return !hasAppName(setup.target) && hasAppName(program)
}

func (setup serviceSetup) configure(program string, enable, explicit bool) error {
	installed, running, err := setup.inspect()
	if err != nil {
		return err
	}
	if !enable && !installed && (!explicit || !sameExecutable(program, setup.target)) {
		return nil
	}
	if enable && running && !explicit && !setup.needsUpdate(program) {
		return nil
	}
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return err
	}
	action := "--remove-service"
	if enable {
		action = "--install-service"
	} else if explicit {
		action = "--uninstall-service"
	}
	if windows.GetCurrentProcessToken().IsElevated() {
		return setup.administer(program, action, user.User.Sid.String())
	}
	return elevatedSetup(program, action, user.User.Sid.String())
}

func elevatedSetup(program, action, sid string) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := windows.CoInitializeEx(0, windows.COINIT_APARTMENTTHREADED); err != nil && !errors.Is(err, windows.Errno(1)) {
		return err
	}
	defer windows.CoUninitialize()
	type shellExecuteInfo struct {
		Size, Mask                          uint32
		Window                              windows.Handle
		Verb, File, Parameters, Directory   *uint16
		Show                                int32
		Instance, ItemList, Class, ClassKey uintptr
		HotKey                              uint32
		Icon                                uintptr
		Process                             windows.Handle
	}
	const keepProcess, synchronous = 0x40, 0x100
	info := shellExecuteInfo{
		Mask: keepProcess | synchronous, Verb: windows.StringToUTF16Ptr("runas"),
		File: windows.StringToUTF16Ptr(program), Parameters: windows.StringToUTF16Ptr(action + " " + sid),
		Show: windows.SW_HIDE,
	}
	info.Size = uint32(unsafe.Sizeof(info))
	ok, _, err := windows.NewLazySystemDLL("shell32.dll").NewProc("ShellExecuteExW").Call(uintptr(unsafe.Pointer(&info)))
	if ok == 0 {
		return err
	}
	defer windows.CloseHandle(info.Process)
	if _, err := windows.WaitForSingleObject(info.Process, windows.INFINITE); err != nil {
		return err
	}
	var code uint32
	if err := windows.GetExitCodeProcess(info.Process, &code); err != nil {
		return err
	}
	if code != 0 {
		return fmt.Errorf("service setup failed (exit code %d)", code)
	}
	return nil
}
