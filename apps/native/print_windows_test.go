package main

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"testing"
	"time"

	"github.com/timzifer/goprint"
)

func TestPrintPlan(t *testing.T) {
	target := printer{"Office", true, true, ""}
	request := settings{"Letter", "landscape", true, true, 3}
	plan, err := printPlan(target, request)
	if err != nil || !plan.Strict || plan.Printer != target.Name || plan.Media != goprint.MediaLetter ||
		plan.Orientation != goprint.Landscape || plan.Color != goprint.Color || plan.Duplex != goprint.DuplexShortEdge || plan.Copies != 3 {
		t.Fatalf("unexpected print plan %+v, %v", plan, err)
	}
	for _, invalid := range []printer{{"Office", false, true, ""}, {"Office", true, false, ""}, {"", true, true, ""}} {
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
}

func TestPrinterAvailability(t *testing.T) {
	if !available(0x400, 0, "USB001", false) || available(0x401, 0, "USB001", false) ||
		available(0x480, 0, "USB001", false) || available(0, 0x400, "USB001", false) ||
		available(0, 0, "USB001,PORTPROMPT:", false) || available(0, 0, "FILE:", false) {
		t.Fatal("unexpected Windows queue eligibility")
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
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	devices, err := system.discover(ctx)
	if err != nil || len(devices) != 1 || devices[0].Name != system.testName {
		t.Fatalf("discovery: %v, %v", devices, err)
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
	if err := system.print(ctx, item.ID, samplePDF(), plan, &run); err != nil {
		data, _ := os.ReadFile(output)
		t.Fatalf("%v, bytes after release: %d", err, len(data))
	}
	entries, err := local.pendingEvents(server)
	if err != nil || len(entries) != 1 || entries[0].state != "submitted" || entries[0].submittedAt == "" {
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
}
