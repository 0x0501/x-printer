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

	"x-printer/internal/pdfium"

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

func samplePDF() []byte {
	var pdf, offsets bytes.Buffer
	pdf.WriteString("%PDF-1.4\n")
	var drawing bytes.Buffer
	for index := range 512 {
		fmt.Fprintf(&drawing, "%.3f 0 0 rg %d %d 12 12 re f\n", float64(index)/512, index%32*14, index/32*14)
	}
	objects := []string{"<</Type/Catalog/Pages 2 0 R>>", "<</Type/Pages/Count 1/Kids[3 0 R]>>",
		"<</Type/Page/Parent 2 0 R/MediaBox[0 0 842 595]/Resources<<>>/Contents 4 0 R>>",
		fmt.Sprintf("<</Length %d>>\nstream\n%sendstream", drawing.Len(), drawing.String())}
	for index, object := range objects {
		fmt.Fprintf(&offsets, "%010d 00000 n \n", pdf.Len())
		fmt.Fprintf(&pdf, "%d 0 obj\n%s\nendobj\n", index+1, object)
	}
	fmt.Fprintf(&pdf, "xref\n0 5\n0000000000 65535 f \n%strailer\n<</Root 1 0 R/Size 5>>\nstartxref\n%d\n%%%%EOF\n", offsets.String(), pdf.Len())
	return pdf.Bytes()
}

func checkPDFDrawing(document *pdfium.Document) error {
	dc, _, err := gdi.NewProc("CreateCompatibleDC").Call(0)
	if dc == 0 {
		return err
	}
	defer deleteDC.Call(dc)
	bitmap, _, err := gdi.NewProc("CreateBitmap").Call(842, 595, 1, 1, 0)
	if bitmap == 0 {
		return err
	}
	defer gdi.NewProc("DeleteObject").Call(bitmap)
	selectObject := gdi.NewProc("SelectObject")
	previous, _, err := selectObject.Call(dc, bitmap)
	if previous == 0 {
		return err
	}
	defer selectObject.Call(dc, previous)
	for index := range document.Pages() {
		const whiteness = 0xff0062
		gdi.NewProc("PatBlt").Call(dc, 0, 0, 842, 595, whiteness)
		if err := document.Render(dc, index, pdfium.Area{Width: 842, Height: 595, DPIX: 72, DPIY: 72}); err != nil {
			return err
		}
		pixel := gdi.NewProc("GetPixel")
		ink, _, _ := pixel.Call(dc, 104, 575)
		paper, _, _ := pixel.Call(dc, 750, 30)
		if ink != 0 || paper != 0xffffff {
			return fmt.Errorf("unexpected PDF drawing on page %d (ink %#x, paper %#x)", index+1, ink, paper)
		}
	}
	return nil
}

func TestEmbeddedPDFium(test *testing.T) {
	if _, err := os.Stat("printer_windows_amd64.syso"); os.IsNotExist(err) {
		test.Skip("generate Windows application resources with go run ./cmd/build -resources")
	}
	ctx := test.Context()
	if err := pdfium.WithDocument(ctx, samplePDF(), checkPDFDrawing); err != nil {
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
		return checkPDFDrawing(document)
	}); err != nil {
		t.Fatal(err)
	}
}
