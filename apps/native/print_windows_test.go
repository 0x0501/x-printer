package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"testing"
	"time"
	"unsafe"

	"x-printer/internal/pdfium"
	"x-printer/internal/testfixture"

	"github.com/timzifer/goprint"
)

func TestPrintPlan(t *testing.T) {
	target := printer{Name: "Office", Color: true, Duplex: true}
	request := settings{"Letter", "landscape", true, true, 3}
	plan, err := printPlan(target, request)
	if err != nil || !plan.Strict || plan.Printer != target.Name || plan.Media != goprint.MediaLetter ||
		plan.Orientation != goprint.Landscape || plan.Color != goprint.Color || plan.Duplex != goprint.DuplexShortEdge || plan.Copies != 3 {
		t.Fatalf("unexpected print plan %+v, %v", plan, err)
	}
	for _, invalid := range []printer{{Name: "Office", Duplex: true}, {Name: "Office", Color: true}, {Color: true, Duplex: true}} {
		if _, err := printPlan(invalid, request); err == nil {
			t.Fatal("incompatible target accepted")
		}
	}
	request = settings{"A4", "portrait", false, false, 1}
	plan, err = printPlan(target, request)
	if err != nil || plan.Color != goprint.Monochrome || plan.Duplex != goprint.DuplexNone || plan.Orientation != goprint.Portrait {
		t.Fatalf("unexpected monochrome plan %+v, %v", plan, err)
	}
	plan, err = printPlan(printer{Name: "Mono"}, request)
	if err != nil || plan.Color != goprint.ColorAuto {
		t.Fatal("monochrome-only printer should use the driver default")
	}
	for _, invalid := range []settings{
		{"A2", "portrait", false, false, 1}, {"A4", "reverse", false, false, 1},
		{"A4", "portrait", false, false, 0}, {"A4", "portrait", false, false, 100},
	} {
		if _, err := printPlan(target, invalid); err == nil {
			t.Fatalf("accepted invalid settings %+v", invalid)
		}
	}
}

func TestPrinterAvailability(t *testing.T) {
	if !available(0x400, 0, "USB001", false) || available(0x401, 0, "USB001", false) ||
		available(0x480, 0, "USB001", false) || available(0, 0x400, "USB001", false) ||
		available(0, 0, "USB001,PORTPROMPT:", false) || available(0, 0, "FILE:", false) {
		t.Fatal("unexpected Windows queue eligibility")
	}
}

func TestGDIMode(t *testing.T) {
	target := printer{Name: "Office", Color: true, Duplex: true}
	for paper, code := range map[string]int16{"Letter": 1, "A3": 8, "A4": 9, "A5": 11} {
		plan, err := printPlan(target, settings{paper, "landscape", true, true, 3})
		if err != nil {
			t.Fatal(err)
		}
		mode := printerMode{Fields: dmPaperWidth | dmPaperLength | dmFormName}
		if err := mode.apply(plan); err != nil || mode.Paper != code || mode.Color != 2 || mode.Orientation != 2 ||
			mode.Duplex != 3 || mode.Copies != 3 || mode.Fields != dmPaperSize|dmCopies|dmColor|dmDuplex|dmOrientation {
			t.Fatalf("incorrect %s DEVMODE: %+v, %v", paper, mode, err)
		}
		for _, change := range []func(*printerMode){
			func(got *printerMode) { got.Color = 1 },
			func(got *printerMode) { got.Fields &^= dmPaperSize },
			func(got *printerMode) { got.Orientation = 1 },
			func(got *printerMode) { got.Copies = 1 },
			func(got *printerMode) { got.Duplex = 1 },
		} {
			got := mode
			change(&got)
			if !errors.Is(mode.check(got), errUnsupportedSettings) {
				t.Fatalf("accepted changed DEVMODE: %+v", got)
			}
		}
	}
	plan, err := printPlan(target, settings{"A4", "portrait", false, false, 1})
	var mode printerMode
	if err != nil || mode.apply(plan) != nil || mode.Orientation != 1 || mode.Duplex != 1 || mode.Color != 1 {
		t.Fatalf("unexpected single-sided mode: %+v, %v", mode, err)
	}
	got := mode
	got.Fields &^= dmDuplex | dmCopies
	if err := mode.check(got); err != nil {
		t.Fatal(err)
	}
	plan, err = printPlan(printer{Name: "Mono", Duplex: true}, settings{"A4", "portrait", false, true, 1})
	mode = printerMode{}
	if err != nil || mode.apply(plan) != nil || mode.Duplex != 2 || mode.Fields&dmColor != 0 {
		t.Fatalf("unexpected monochrome duplex mode: %+v, %v", mode, err)
	}
}

func samplePDF() []byte { return testfixture.PDF() }

func checkPDFDrawing(ctx context.Context, document *pdfium.Document, mode goprint.ColorMode, wantColor bool) error {
	// Force a second, short band and a nonzero top offset on a color printer
	// printing in monochrome. Both image widths need DWORD row padding.
	scale, margin := 1, 0
	if mode == goprint.Monochrome {
		scale, margin = 3, 10
	}
	width, height := 842*scale, 595*scale+2*margin
	dc, _, err := gdi.NewProc("CreateCompatibleDC").Call(0)
	if dc == 0 {
		return err
	}
	defer deleteDC.Call(dc)
	// A one-bit bitmap would hide any color left in the print output.
	bitmap, _, err := gdi.NewProc("CreateBitmap").Call(uintptr(width), uintptr(height), 1, 32, 0)
	if bitmap == 0 {
		return err
	}
	defer gdi.NewProc("DeleteObject").Call(bitmap)
	selectObject := gdi.NewProc("SelectObject")
	pixels := make([]uint32, width*height)
	for index := range document.Pages() {
		previous, _, err := selectObject.Call(dc, bitmap)
		if previous == 0 {
			return err
		}
		const whiteness = 0xff0062
		ok, _, err := gdi.NewProc("PatBlt").Call(dc, 0, 0, uintptr(width), uintptr(height), whiteness)
		if ok == 0 {
			selectObject.Call(dc, previous)
			return err
		}
		area := pdfium.Area{Width: width, Height: height, DPIX: 72, DPIY: 72}
		renderErr := renderPage(ctx, document, dc, index, area, mode)
		if result, _, err := selectObject.Call(dc, previous); result == 0 {
			return err
		}
		if renderErr != nil {
			return renderErr
		}
		// BITMAPINFOHEADER for a top-down, 32-bit BI_RGB readback.
		header := [10]int32{40, int32(width), -int32(height), 32<<16 | 1}
		lines, _, err := gdi.NewProc("GetDIBits").Call(dc, bitmap, 0, uintptr(height),
			uintptr(unsafe.Pointer(&pixels[0])), uintptr(unsafe.Pointer(&header)), 0)
		if lines != uintptr(height) {
			return fmt.Errorf("GetDIBits read %d rows: %w", lines, err)
		}
		if mode == goprint.Monochrome {
			for y := range height {
				want := uint32(0xffffff)
				if y >= margin && y < height-margin {
					want = 0x969696 // green
					if y >= margin+575*scale {
						want = 0x1d1d1d // blue
					}
				}
				if got := pixels[y*width+800*scale] & 0xffffff; got != want {
					return fmt.Errorf("row %d RGB #%06x, want #%06x", y, got, want)
				}
			}
		}
		for _, sample := range []struct {
			x, y      int
			rgb, gray uint32
		}{
			{440, 379, 0xff0000, 76}, {636, 459, 0x0000ff, 29},
			{636, 259, 0x7f7fff, 142}, {750, 30, 0xffffff, 255},
		} {
			got, want := pixels[(sample.y*scale+margin)*width+sample.x*scale]&0xffffff, sample.rgb
			if !wantColor {
				want = sample.gray * 0x010101
			}
			for _, shift := range []int{0, 8, 16} {
				// Allow for JPEG compression in Microsoft Print to PDF.
				if diff := int(byte(got>>shift)) - int(byte(want>>shift)); diff < -5 || diff > 5 {
					return fmt.Errorf("page %d (%d,%d) RGB #%06x, want #%06x", index+1, sample.x, sample.y, got, want)
				}
			}
		}
		if !wantColor {
			for i, rgb := range pixels {
				if byte(rgb) != byte(rgb>>8) || byte(rgb) != byte(rgb>>16) {
					return fmt.Errorf("page %d (%d,%d) leaked color #%06x", index+1, i%width, i/width, rgb&0xffffff)
				}
			}
		}
	}
	return nil
}

func TestEmbeddedPDFium(test *testing.T) {
	if _, err := os.Stat("printer_windows_amd64.syso"); os.IsNotExist(err) {
		test.Skip("generate Windows application resources with go run ./cmd/build -resources")
	}
	ctx := test.Context()
	if err := pdfium.WithDocument(ctx, samplePDF(), func(document *pdfium.Document) error {
		for _, tc := range []struct{ capable, color bool }{{true, true}, {true, false}, {false, false}} {
			plan, err := printPlan(printer{Name: "Office", Color: tc.capable}, settings{"A4", "landscape", tc.color, false, 1})
			if err != nil {
				return err
			}
			if err := checkPDFDrawing(ctx, document, plan.Color, tc.color); err != nil {
				return fmt.Errorf("mode %d: %w", plan.Color, err)
			}
		}
		area := pdfium.Area{Width: 842, Height: 595, DPIX: 72, DPIY: 72}
		if err := renderPage(ctx, document, 0, 0, area, goprint.Monochrome); err == nil {
			return errors.New("accepted a failed GDI transfer")
		}
		cancelled, cancel := context.WithCancel(ctx)
		cancel()
		if err := renderPage(cancelled, document, 0, 0, area, goprint.Monochrome); !errors.Is(err, context.Canceled) {
			return fmt.Errorf("cancelled rendering returned %v", err)
		}
		return nil
	}); err != nil {
		test.Fatal(err)
	}
	reject := func(*pdfium.Document) error {
		test.Fatal("unexpected rendering")
		return nil
	}
	if err := pdfium.WithDocument(ctx, []byte("broken"), reject); err == nil {
		test.Fatal("accepted damaged PDF")
	}
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if err := pdfium.WithDocument(canceled, samplePDF(), reject); !errors.Is(err, context.Canceled) {
		test.Fatal(err)
	}
}

type discoveryOnlyProvider struct {
	goprint.Provider
	listed  bool
	queried string
}

func (provider *discoveryOnlyProvider) Printers(ctx context.Context) ([]goprint.Printer, error) {
	provider.listed = true
	return provider.Provider.Printers(ctx)
}

func (provider *discoveryOnlyProvider) Capabilities(ctx context.Context, name string) (goprint.Capabilities, error) {
	provider.queried = name
	return provider.Provider.Capabilities(ctx, name)
}

func (provider *discoveryOnlyProvider) Print(context.Context, goprint.Document, goprint.Settings) (*goprint.Job, error) {
	return nil, errors.New("unexpected submission through the goprint system renderer")
}

func TestWindowsOutput(t *testing.T) {
	if createVirtual == nil {
		t.Skip("requires -tags virtual")
	}
	output := filepath.Join(t.TempDir(), "test.pdf")
	system, closeQueue, err := createVirtual(output)
	if err != nil {
		t.Fatal(err)
	}
	defer closeQueue()
	original := goprint.Default
	provider := &discoveryOnlyProvider{Provider: goprint.System()}
	goprint.Default = goprint.NewClient(provider)
	defer func() { goprint.Default = original }()
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	devices, err := system.discover(ctx)
	if err != nil || len(devices) != 1 || devices[0].Name != system.testName {
		t.Fatalf("discovery: %v, %v", devices, err)
	}
	if !provider.listed || provider.queried != system.testName {
		t.Fatal("goprint discovery and capability lookup are required")
	}
	if queueReady(system.testName, false) {
		t.Fatal("interactive printer exposed")
	}
	plan, err := printPlan(devices[0], settings{"A4", "landscape", false, false, 2})
	if err != nil {
		t.Fatal(err)
	}
	local, err := openStore(filepath.Join(t.TempDir(), "virtual.sqlite3"))
	if err != nil {
		t.Fatal(err)
	}
	defer local.close()
	server := testAPI(t, testProfile())
	item := job{lease: lease{"FEDCBA9876543210", "virtual"}, Printer: system.testName}
	run := execution{local: local, server: server, lease: item.lease}
	if err := local.begin(server, event{item.lease, server.device, unsubmitted, ""}, &item); err != nil {
		t.Fatal(err)
	}
	if err := run.submitting(); err != nil {
		t.Fatal(err)
	}
	if err := system.print(ctx, item.ID, []byte("broken"), plan, &run); !errors.Is(err, errPDFiumPreparation) || run.handedOff {
		t.Fatalf("damaged PDF reached submission: %v", err)
	}
	pending, err := local.pendingEvents(server)
	if err != nil || len(pending) != 1 || pending[0].spoolID != "" || pending[0].submittedAt != "" {
		t.Fatalf("unexpected handoff for damaged PDF: %+v, %v", pending, err)
	}
	if _, err := os.Stat(output); !os.IsNotExist(err) {
		t.Fatalf("unexpected output for damaged PDF: %v", err)
	}
	if err := system.print(ctx, item.ID, samplePDF(), plan, &run); err != nil {
		data, _ := os.ReadFile(output)
		t.Fatalf("%v, bytes after release: %d", err, len(data))
	}
	entries, err := local.pendingEvents(server)
	if err != nil || len(entries) != 1 || entries[0].state != "submitted" || entries[0].submittedAt == "" ||
		!run.handedOff || entries[0].spoolID == "" {
		t.Fatalf("missing Windows submission: %+v %v", entries, err)
	}
	t.Logf("Microsoft Print to PDF spooler job ID %q", entries[0].spoolID)
	data, err := os.ReadFile(output)
	if err != nil || !bytes.HasPrefix(data, []byte("%PDF-")) || !bytes.HasSuffix(bytes.TrimSpace(data), []byte("%%EOF")) {
		t.Fatalf("incomplete Windows output: %v", err)
	}
	if pages := regexp.MustCompile(`/Type\s*/Page\b`).FindAll(data, -1); len(pages) != 2 {
		t.Fatalf("expected two copies, got %d", len(pages))
	}
	if err := pdfium.WithDocument(ctx, data, func(document *pdfium.Document) error {
		if document.Pages() != 2 {
			return fmt.Errorf("PDFium read %d pages", document.Pages())
		}
		// Inspect the output in full color so a missed conversion is visible.
		return checkPDFDrawing(ctx, document, goprint.Color, false)
	}); err != nil {
		t.Fatal(err)
	}

	plan, err = printPlan(devices[0], settings{"A4", "landscape", true, false, 1})
	if err != nil {
		t.Fatal(err)
	}
	system.output = filepath.Join(t.TempDir(), "color.pdf")
	if err := system.print(ctx, "FEDCBA9876543211", samplePDF(), plan, nil); err != nil {
		t.Fatal(err)
	}
	data, err = os.ReadFile(system.output)
	if err != nil {
		t.Fatal(err)
	}
	if err := pdfium.WithDocument(ctx, data, func(document *pdfium.Document) error {
		return checkPDFDrawing(ctx, document, goprint.Color, true)
	}); err != nil {
		t.Fatal(err)
	}
}
