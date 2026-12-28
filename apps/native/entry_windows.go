//go:build !updater_preview

package main

import (
	"log"
	"os"
	"os/exec"
	"strconv"

	"golang.org/x/sys/windows"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		log.Print(err)
		if len(os.Args) == 1 || os.Args[1] == "--after-update" {
			windows.MessageBox(0, windows.StringToUTF16Ptr(err.Error()), windows.StringToUTF16Ptr(appName), windows.MB_ICONERROR)
		}
		os.Exit(1)
	}
	// run has closed the station database and released both instance locks.
	if relaunchProgram != "" {
		child := exec.Command(relaunchProgram, "--after-update", strconv.Itoa(os.Getpid()))
		if err := child.Start(); err != nil {
			windows.MessageBox(0, windows.StringToUTF16Ptr(err.Error()), windows.StringToUTF16Ptr(appName), windows.MB_ICONERROR)
			os.Exit(1)
		}
		_ = child.Process.Release()
	}
}
