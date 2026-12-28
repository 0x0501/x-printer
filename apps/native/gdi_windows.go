package main

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"time"
	"unsafe"

	"x-printer/internal/pdfium"

	"github.com/timzifer/goprint"
	"golang.org/x/sys/windows"
)

var (
	errPDFiumPreparation = errors.New("before GDI submission")
	documentProperties   = spooler.NewProc("DocumentPropertiesW")
	getJob               = spooler.NewProc("GetJobW")
	gdi                  = windows.NewLazySystemDLL("gdi32.dll")
	createDC             = gdi.NewProc("CreateDCW")
	deleteDC             = gdi.NewProc("DeleteDC")
	getDeviceCaps        = gdi.NewProc("GetDeviceCaps")
	startDoc             = gdi.NewProc("StartDocW")
	endDoc               = gdi.NewProc("EndDoc")
	abortDoc             = gdi.NewProc("AbortDoc")
	startPage            = gdi.NewProc("StartPage")
	endPage              = gdi.NewProc("EndPage")
)

type printerMode struct {
	DeviceName                        [32]uint16
	Spec, Version, Size, Extra        uint16
	Fields                            uint32
	Orientation, Paper, Length, Width int16
	Scale, Copies, Source, Quality    int16
	Color, Duplex                     int16
}

type docInfo struct {
	Size                   int32
	Name, Output, DataType *uint16
	Flags                  uint32
}

const (
	dmOrientation = 0x1
	dmPaperSize   = 0x2
	dmPaperLength = 0x4
	dmPaperWidth  = 0x8
	dmCopies      = 0x100
	dmColor       = 0x800
	dmDuplex      = 0x1000
	dmFormName    = 0x10000
)

func (mode *printerMode) apply(plan goprint.Settings) error {
	mode.Fields &^= dmPaperLength | dmPaperWidth | dmFormName
	mode.Fields |= dmOrientation | dmPaperSize | dmCopies | dmDuplex
	mode.Paper = map[goprint.Media]int16{
		goprint.MediaLetter: 1, goprint.MediaA3: 8, goprint.MediaA4: 9, goprint.MediaA5: 11,
	}[plan.Media]
	mode.Orientation = map[goprint.Orientation]int16{goprint.Portrait: 1, goprint.Landscape: 2}[plan.Orientation]
	mode.Duplex = map[goprint.Duplex]int16{
		goprint.DuplexNone: 1, goprint.DuplexLongEdge: 2, goprint.DuplexShortEdge: 3,
	}[plan.Duplex]
	if mode.Paper == 0 || mode.Orientation == 0 || mode.Duplex == 0 || plan.Copies < 1 || plan.Copies > 99 {
		return errUnsupportedSettings
	}
	mode.Copies = int16(plan.Copies)
	if plan.Color != goprint.ColorAuto {
		mode.Fields |= dmColor
		mode.Color = 1
		if plan.Color == goprint.Color {
			mode.Color = 2
		}
	}
	return nil
}

func (want printerMode) check(got printerMode) error {
	for _, setting := range []struct {
		name      string
		field     uint32
		want, got int16
	}{
		{"paper", dmPaperSize, want.Paper, got.Paper},
		{"orientation", dmOrientation, want.Orientation, got.Orientation},
		{"copies", dmCopies, want.Copies, got.Copies},
		{"color", dmColor, want.Color, got.Color},
		{"duplex", dmDuplex, want.Duplex, got.Duplex},
	} {
		if want.Fields&setting.field == 0 {
			continue
		}
		if got.Fields&setting.field == 0 && (setting.field == dmDuplex || setting.field == dmCopies) && setting.want == 1 {
			continue
		}
		if got.Fields&setting.field == 0 || setting.got != setting.want {
			return fmt.Errorf("%w: %s requested %d, driver returned %d (fields %#x)",
				errUnsupportedSettings, setting.name, setting.want, setting.got, got.Fields)
		}
	}
	return nil
}

func printerDC(handle uintptr, name *uint16, plan goprint.Settings) (uintptr, error) {
	// The test-only Microsoft PDF driver rejects monochrome. Limit its
	// exception to this DEVMODE copy, preserving the job's rendering mode.
	if plan.Vendor[goprint.VendorOutputFile] != "" && plan.Color == goprint.Monochrome {
		plan.Color = goprint.ColorAuto
	}
	const outBuffer, inBuffer = 2, 8
	size, _, err := documentProperties.Call(0, handle, uintptr(unsafe.Pointer(name)), 0, 0, 0)
	if size < unsafe.Sizeof(printerMode{}) || size > 16<<20 {
		return 0, fmt.Errorf("DocumentPropertiesW size %d: %w", int32(size), err)
	}
	defaults, merged := make([]byte, size), make([]byte, size)
	want, got := (*printerMode)(unsafe.Pointer(&defaults[0])), (*printerMode)(unsafe.Pointer(&merged[0]))
	result, _, err := documentProperties.Call(0, handle, uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(want)), 0, outBuffer)
	if result != 1 || uintptr(want.Size) < unsafe.Sizeof(*want) || uintptr(want.Size)+uintptr(want.Extra) > size {
		return 0, fmt.Errorf("DocumentPropertiesW defaults: %w", err)
	}
	if err := want.apply(plan); err != nil {
		return 0, err
	}
	result, _, err = documentProperties.Call(0, handle, uintptr(unsafe.Pointer(name)),
		uintptr(unsafe.Pointer(got)), uintptr(unsafe.Pointer(want)), inBuffer|outBuffer)
	if result != 1 || uintptr(got.Size) < unsafe.Sizeof(*got) || uintptr(got.Size)+uintptr(got.Extra) > size {
		return 0, fmt.Errorf("DocumentPropertiesW merge: %w", err)
	}
	if err := want.check(*got); err != nil {
		return 0, err
	}
	dc, _, err := createDC.Call(0, uintptr(unsafe.Pointer(name)), 0, uintptr(unsafe.Pointer(got)))
	if dc == 0 {
		return 0, fmt.Errorf("CreateDCW: %w", err)
	}
	return dc, nil
}

func printPDFium(ctx context.Context, title string, data []byte, plan goprint.Settings, run *execution) error {
	name, err := windows.UTF16PtrFromString(plan.Printer)
	if err != nil {
		return fmt.Errorf("%w: %w", errPDFiumPreparation, err)
	}
	var handle uintptr
	ok, _, err := openPrinter.Call(uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(&handle)), 0)
	if ok == 0 {
		return fmt.Errorf("%w: OpenPrinterW: %w", errPDFiumPreparation, err)
	}
	defer closePrinter.Call(handle)
	var spoolID uintptr
	attempted := false
	err = pdfium.WithDocument(ctx, data, func(document *pdfium.Document) error {
		dc, err := printerDC(handle, name, plan)
		if err != nil {
			return err
		}
		defer deleteDC.Call(dc)
		capability := func(index uintptr) int {
			value, _, _ := getDeviceCaps.Call(dc, index)
			return int(int32(value))
		}
		area := pdfium.Area{Width: capability(8), Height: capability(10), DPIX: capability(88), DPIY: capability(90)}
		if area.Width <= 0 || area.Height <= 0 || area.DPIX <= 0 || area.DPIY <= 0 {
			return errors.New("GetDeviceCaps returned an invalid print area")
		}
		var info docInfo
		info.Size = int32(unsafe.Sizeof(info))
		info.Name, err = windows.UTF16PtrFromString(title)
		if err != nil {
			return err
		}
		if output := plan.Vendor[goprint.VendorOutputFile]; output != "" {
			info.Output, err = windows.UTF16PtrFromString(output)
			if err != nil {
				return err
			}
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		attempted = true
		spoolID, _, err = startDoc.Call(dc, uintptr(unsafe.Pointer(&info)))
		if int32(spoolID) <= 0 {
			return fmt.Errorf("StartDocW: %w", err)
		}
		finished := false
		defer func() {
			if !finished {
				abortDoc.Call(dc)
			}
		}()
		if err := run.submitted(strconv.FormatUint(uint64(spoolID), 10)); err != nil {
			return fmt.Errorf("saving Windows job: %w", err)
		}
		for index := range document.Pages() {
			if err := ctx.Err(); err != nil {
				return err
			}
			if result, _, err := startPage.Call(dc); int32(result) <= 0 {
				return fmt.Errorf("StartPage %d: %w", index+1, err)
			}
			if err := renderPage(ctx, document, dc, index, area, plan.Color); err != nil {
				return fmt.Errorf("page %d: %w", index+1, err)
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			if result, _, err := endPage.Call(dc); int32(result) <= 0 {
				return fmt.Errorf("EndPage %d: %w", index+1, err)
			}
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if result, _, err := endDoc.Call(dc); int32(result) <= 0 {
			return fmt.Errorf("EndDoc: %w", err)
		}
		finished = true
		return nil
	})
	if err != nil {
		if !attempted {
			return fmt.Errorf("%w: %w", errPDFiumPreparation, err)
		}
		return err
	}
	return waitForGDI(ctx, handle, spoolID, title, run)
}

func renderPage(ctx context.Context, document *pdfium.Document, dc uintptr, index int, area pdfium.Area, mode goprint.ColorMode) error {
	// ColorAuto is used for monochrome jobs on monochrome-only printers.
	return document.Render(ctx, dc, index, area, mode == goprint.Color)
}

func waitForGDI(ctx context.Context, handle, spoolID uintptr, title string, run *execution) error {
	var watch spoolWatch
	var firstDetail string
	interrupted := func(err error) error {
		if firstDetail == "" {
			return err
		}
		return fmt.Errorf("%w after %s of recovery, %s", err, time.Since(watch.firstFault).Round(time.Millisecond), firstDetail)
	}
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	buffer := make([]byte, 4096)
	for {
		var needed uint32
		ok, _, err := getJob.Call(handle, spoolID, 1, uintptr(unsafe.Pointer(&buffer[0])),
			uintptr(len(buffer)), uintptr(unsafe.Pointer(&needed)))
		if ok == 0 {
			if errors.Is(err, windows.ERROR_INVALID_PARAMETER) {
				if watch.disappeared() == spoolFinished {
					return nil
				}
				return interrupted(fmt.Errorf("Windows job disappeared: %w", err))
			}
			if errors.Is(err, windows.ERROR_INSUFFICIENT_BUFFER) && needed > uint32(len(buffer)) && needed <= 16<<20 {
				buffer = make([]byte, needed)
				continue
			}
			return interrupted(fmt.Errorf("GetJobW %d: %w", spoolID, err))
		}
		info := (*jobInfo)(unsafe.Pointer(&buffer[0]))
		if info.ID != uint32(spoolID) || windows.UTF16PtrToString(info.Document) != title {
			return interrupted(fmt.Errorf("Windows job %d changed identity", spoolID))
		}
		now := time.Now()
		custom := info.Description != nil && *info.Description != 0
		result := watch.observe(now, info.Status, custom)
		if result == spoolFinished {
			return nil
		}
		if result == spoolUncertain || (firstDetail == "" && !watch.firstFault.IsZero()) {
			printer := "unknown"
			if snapshot, ok := readPrinterInfo(handle); ok {
				printer = fmt.Sprintf("%#x", snapshot.Status)
				if fault := faultFor(snapshot.Status, snapshot.Attributes); fault != "" {
					printer += " (" + string(fault) + ")"
				}
			}
			detail := watch.diagnostic(now, info.snapshot(), printer)
			if result == spoolUncertain {
				return fmt.Errorf("Output uncertain: %s", detail)
			}
			firstDetail = detail
			if run != nil && run.server != nil {
				run.server.note("printing", run.ID, fmt.Errorf("Monitoring recovery: %s", detail))
			}
		}
		select {
		case <-ctx.Done():
			if firstDetail == "" {
				detail := watch.diagnostic(time.Now(), info.snapshot(), "unknown")
				return fmt.Errorf("%w: %s", ctx.Err(), detail)
			}
			return interrupted(ctx.Err())
		case <-ticker.C:
		}
	}
}
