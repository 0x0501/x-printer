package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"strings"
	"unsafe"

	"github.com/timzifer/goprint"
	"golang.org/x/sys/windows"
)

type printer struct {
	Name   string `json:"name"`
	Color  bool   `json:"color"`
	Duplex bool   `json:"duplex"`
}

type settings struct {
	Paper, Orientation string
	Color, Duplex      bool
	Copies             int
}

type printerInfo struct {
	Server, Name, Share, Port, Driver, Comment, Location *uint16
	DevMode                                              uintptr
	Separator, Processor, Datatype, Parameters           *uint16
	Security                                             uintptr
	Attributes, Priority, DefaultPriority, Start, Until  uint32
	Status, Jobs, AveragePPM                             uint32
}

var (
	createVirtual func(string) (printSystem, func(), error)
	spooler       = windows.NewLazySystemDLL("winspool.drv")
	openPrinter   = spooler.NewProc("OpenPrinterW")
	getPrinter    = spooler.NewProc("GetPrinterW")
	closePrinter  = spooler.NewProc("ClosePrinter")
)

func available(status, attributes uint32, ports string, virtual bool) bool {
	const (
		paused       = 1
		failed       = 2
		deleting     = 4
		jammed       = 8
		paperOut     = 16
		paperProblem = 64
		offline      = 128
		unavailable  = 0x1000
		noToner      = 0x40000
		attention    = 0x100000
		doorOpen     = 0x400000
		workOffline  = 0x400
	)
	if status&(paused|failed|deleting|jammed|paperOut|paperProblem|offline|unavailable|noToner|attention|doorOpen) != 0 || attributes&workOffline != 0 {
		return false
	}
	if virtual {
		return ports == "PORTPROMPT:"
	}
	for port := range strings.SplitSeq(ports, ",") {
		switch strings.ToUpper(strings.TrimSpace(port)) {
		case "", "FILE:", "PORTPROMPT:", "SHRFAX:", "SENDTOONENOTE:":
			return false
		}
	}
	return true
}

func queueReady(name string, virtual bool) bool {
	encoded, err := windows.UTF16PtrFromString(name)
	if err != nil || name == "" || strings.Contains(name, "://") {
		return false
	}
	var handle uintptr
	ok, _, _ := openPrinter.Call(uintptr(unsafe.Pointer(encoded)), uintptr(unsafe.Pointer(&handle)), 0)
	if ok == 0 {
		return false
	}
	defer closePrinter.Call(handle)
	var size uint32
	getPrinter.Call(handle, 2, 0, 0, uintptr(unsafe.Pointer(&size)))
	if size < uint32(unsafe.Sizeof(printerInfo{})) || size > 16<<20 {
		return false
	}
	data := make([]byte, size)
	ok, _, _ = getPrinter.Call(handle, 2, uintptr(unsafe.Pointer(&data[0])), uintptr(size), uintptr(unsafe.Pointer(&size)))
	if ok == 0 {
		return false
	}
	info := (*printerInfo)(unsafe.Pointer(&data[0]))
	return available(info.Status, info.Attributes, windows.UTF16PtrToString(info.Port), virtual)
}

type printSystem struct {
	testName, output string
}

func (system printSystem) discover(ctx context.Context) ([]printer, error) {
	queues, err := goprint.Printers(ctx)
	if err != nil {
		return nil, err
	}
	var result []printer
	for _, queue := range queues {
		if system.testName != "" {
			if queue.Name != system.testName {
				continue
			}
		} else if queue.ToFile {
			continue
		}
		if !queueReady(queue.Name, system.testName != "") {
			continue
		}
		caps, err := goprint.GetCapabilities(ctx, queue.Name)
		if err != nil {
			log.Printf("Printer capabilities for %q: %v", queue.Name, err)
			continue
		}
		result = append(result, printer{queue.Name, caps.Color, caps.Duplex})
	}
	return result, nil
}

func printPlan(target printer, request settings) (goprint.Settings, error) {
	plan := goprint.Settings{
		Printer: target.Name, Strict: true, Copies: request.Copies,
		Orientation: goprint.Portrait, Scaling: goprint.ScalingFit,
		Duplex: goprint.DuplexNone,
	}
	if target.Name == "" || request.Copies < 1 || request.Copies > 99 {
		return plan, errors.New("invalid printer or copy count")
	}
	switch request.Paper {
	case "A3":
		plan.Media = goprint.MediaA3
	case "A4":
		plan.Media = goprint.MediaA4
	case "A5":
		plan.Media = goprint.MediaA5
	case "Letter":
		plan.Media = goprint.MediaLetter
	default:
		return plan, errors.New("unknown paper")
	}
	if request.Orientation == "landscape" {
		plan.Orientation = goprint.Landscape
	} else if request.Orientation != "portrait" {
		return plan, errors.New("unknown orientation")
	}
	if request.Color {
		if !target.Color {
			return plan, errors.New("color unavailable")
		}
		plan.Color = goprint.Color
	} else if target.Color {
		plan.Color = goprint.Monochrome
	}
	if request.Duplex {
		if !target.Duplex {
			return plan, errors.New("duplex unavailable")
		}
		plan.Duplex = goprint.DuplexLongEdge
		if plan.Orientation == goprint.Landscape {
			plan.Duplex = goprint.DuplexShortEdge
		}
	}
	return plan, nil
}

func (system printSystem) print(ctx context.Context, id string, pdf []byte, plan goprint.Settings) error {
	if system.testName != "" {
		if plan.Printer != system.testName || system.output == "" {
			return errors.New("virtual printer mismatch")
		}
		plan.Vendor = map[string]string{goprint.VendorOutputFile: system.output}
		if plan.Color == goprint.Monochrome {
			plan.Color = goprint.ColorAuto
		}
	}
	if !queueReady(plan.Printer, system.testName != "") {
		return errors.New("printer unavailable or requires interaction")
	}
	job, err := goprint.Print(ctx, goprint.PDFBytes("X Printer "+id, pdf), plan)
	if err != nil {
		return fmt.Errorf("Windows submission: %w", err)
	}
	if err := job.Wait(ctx); err != nil {
		return fmt.Errorf("Windows job %s: %w", job.ID(), err)
	}
	if warnings := job.Warnings(); len(warnings) > 0 {
		return fmt.Errorf("Windows driver: %v", warnings)
	}
	return nil
}
