package main

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"log"
	"strings"
	"unsafe"

	"x-printer/internal/pdfium"

	"github.com/timzifer/goprint"
	"golang.org/x/sys/windows"
)

type printer struct {
	Name    string        `json:"name"`
	Color   bool          `json:"color"`
	Duplex  bool          `json:"duplex"`
	Fault   string        `json:"fault,omitempty"`
	Windows *windowsState `json:"windows,omitempty"`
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

type printerFault string

var errUnsupportedSettings = errors.New("printer rejected settings before submission")

func (fault printerFault) Error() string {
	return string(fault)
}

func faultFor(status, attributes uint32) printerFault {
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
	switch {
	case status&jammed != 0:
		return "paper_jam"
	case status&paperOut != 0:
		return "paper_out"
	case status&(offline|unavailable|deleting) != 0 || attributes&workOffline != 0:
		return "offline"
	case status&(paused|failed|paperProblem|noToner|attention|doorOpen) != 0:
		return "attention"
	}
	return ""
}

func available(status, attributes uint32, ports string, virtual bool) bool {
	if faultFor(status, attributes) != "" {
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
	fault, eligible := queueStatus(name, virtual)
	return eligible && fault == ""
}

func queueStatus(name string, virtual bool) (printerFault, bool) {
	info, ok := queueInfo(name, virtual)
	if !ok {
		return "", false
	}
	return faultFor(info.Status, info.Attributes), true
}

func queueInfo(name string, virtual bool) (*printerInfo, bool) {
	encoded, err := windows.UTF16PtrFromString(name)
	if err != nil || name == "" || strings.Contains(name, "://") {
		return nil, false
	}
	var handle uintptr
	ok, _, _ := openPrinter.Call(uintptr(unsafe.Pointer(encoded)), uintptr(unsafe.Pointer(&handle)), 0)
	if ok == 0 {
		return nil, false
	}
	defer closePrinter.Call(handle)
	info, okInfo := readPrinterInfo(handle)
	if !okInfo {
		return nil, false
	}
	return info, available(0, 0, windows.UTF16PtrToString(info.Port), virtual)
}

func readPrinterInfo(handle uintptr) (*printerInfo, bool) {
	var size uint32
	getPrinter.Call(handle, 2, 0, 0, uintptr(unsafe.Pointer(&size)))
	if size < uint32(unsafe.Sizeof(printerInfo{})) || size > 16<<20 {
		return nil, false
	}
	data := make([]byte, size)
	ok, _, _ := getPrinter.Call(handle, 2, uintptr(unsafe.Pointer(&data[0])), uintptr(size), uintptr(unsafe.Pointer(&size)))
	if ok == 0 {
		return nil, false
	}
	return (*printerInfo)(unsafe.Pointer(&data[0])), true
}

type printSystem struct {
	testName, output string
}

func (printSystem) spoolJobs(printer string) []spoolEntry {
	return spoolJobs(printer)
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
		info, eligible := queueInfo(queue.Name, system.testName != "")
		if !eligible {
			continue
		}
		state := &windowsState{Status: info.Status, Attributes: info.Attributes}
		fault := faultFor(info.Status, info.Attributes)
		if info.Jobs > 0 {
			state.inspect(spoolJobs(queue.Name))
			if fault == "" && (state.Blocker != nil || state.Unreadable) {
				fault = "attention"
			}
		}
		if fault != "" {
			result = append(result, printer{Name: queue.Name, Fault: string(fault), Windows: state})
			continue
		}
		caps, err := goprint.GetCapabilities(ctx, queue.Name)
		if err != nil {
			log.Printf("Printer capabilities for %q: %v", queue.Name, err)
			continue
		}
		result = append(result, printer{Name: queue.Name, Color: caps.Color, Duplex: caps.Duplex, Windows: state})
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

func (item lease) title() string {
	sum := sha256.Sum256([]byte(item.Lease))
	return fmt.Sprintf("X Printer %s %x", item.ID, sum[:8])
}

func (system printSystem) print(ctx context.Context, id string, pdf []byte, plan goprint.Settings, run *execution) error {
	if system.testName != "" {
		if plan.Printer != system.testName || system.output == "" {
			return errors.New("virtual printer mismatch")
		}
		plan.Vendor = map[string]string{goprint.VendorOutputFile: system.output}
		if plan.Color == goprint.Monochrome {
			plan.Color = goprint.ColorAuto
		}
	}
	fault, eligible := queueStatus(plan.Printer, system.testName != "")
	if !eligible {
		return printerFault("offline")
	}
	if fault != "" {
		return fault
	}
	title := "X Printer " + id
	if run != nil {
		title = run.title()
	}
	log.Printf("%s · PDFium %s", id, pdfium.Build)
	if err := printPDFium(ctx, title, pdf, plan, run); err != nil {
		return fmt.Errorf("PDFium %s: %w", pdfium.Build, err)
	}
	return nil
}
