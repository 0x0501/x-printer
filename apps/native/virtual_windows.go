//go:build virtual

package main

import (
	"bufio"
	"crypto/rand"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"unsafe"

	"github.com/egoist/mygo"
	_ "github.com/egoist/mygo/plugins/automation"
	"golang.org/x/sys/windows"
)

func init() {
	createVirtual = newFilePrinter
	if language := os.Getenv("X_PRINTER_TEST_LANGUAGE"); language == "en" || language == "zh" {
		systemLanguage = language
	}
	mygo.App.WhenReady(func() {
		if os.Getenv("X_PRINTER_OUTPUT") != "" {
			go func() {
				commands := bufio.NewScanner(os.Stdin)
				for commands.Scan() {
					if commands.Text() == "show" {
						mygo.RunOnMain(func() {
							for _, window := range mygo.Windows() {
								if window.IsMinimized() {
									window.Restore()
								}
								window.Show()
								window.Focus()
							}
						})
					}
				}
				mygo.RunOnMain(mygo.App.Quit)
			}()
		}
	})
}

func newFilePrinter(output string) (printSystem, func(), error) {
	if !filepath.IsAbs(output) || filepath.Ext(output) != ".pdf" {
		return printSystem{}, nil, errors.New("set X_PRINTER_OUTPUT to an absolute PDF path")
	}
	name := "x-printer-test-" + rand.Text()
	info := printerInfo{
		Name: windows.StringToUTF16Ptr(name), Port: windows.StringToUTF16Ptr("PORTPROMPT:"),
		Driver:    windows.StringToUTF16Ptr("Microsoft Print To PDF"),
		Processor: windows.StringToUTF16Ptr("winprint"), Datatype: windows.StringToUTF16Ptr("RAW"),
	}
	handle, _, err := spooler.NewProc("AddPrinterW").Call(0, 2, uintptr(unsafe.Pointer(&info)))
	if handle == 0 {
		return printSystem{}, nil, fmt.Errorf("creating test printer: %w", err)
	}
	return printSystem{name, output}, func() {
		if ok, _, err := spooler.NewProc("DeletePrinter").Call(handle); ok == 0 {
			log.Printf("Removing %s: %v", name, err)
		}
		closePrinter.Call(handle)
	}, nil
}
