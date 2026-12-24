package pdfium

import (
	"math"
	"os"
	"path/filepath"
	"testing"
)

func TestPrintArea(test *testing.T) {
	area := Area{Width: 2400, Height: 6000, DPIX: 300, DPIY: 600}
	left, top, width, height, err := area.fit(100, 100)
	if err != nil || left != 0 || top != 600 || width != 2400 || height != 4800 {
		test.Fatalf("square page distorted: %d %d %d %d %v", left, top, width, height, err)
	}
	left, top, width, height, err = area.fit(100, 200)
	if err != nil || left != 450 || top != 0 || width != 1500 || height != 6000 {
		test.Fatalf("portrait page distorted: %d %d %d %d %v", left, top, width, height, err)
	}
	for _, invalid := range []float64{0, -1, math.Inf(1), math.NaN()} {
		if _, _, _, _, err := area.fit(invalid, 100); err == nil {
			test.Errorf("accepted invalid size %v", invalid)
		}
	}
}

func TestRejectUnverifiedPDFium(test *testing.T) {
	if VerifyArchive([]byte("modified archive")) == nil {
		test.Fatal("invalid archive accepted")
	}
	root, err := os.OpenRoot(test.TempDir())
	if err != nil {
		test.Fatal(err)
	}
	defer root.Close()
	for _, value := range []string{"first", "replacement"} {
		if err := install(root, "pdfium.dll", []byte(value)); err != nil {
			test.Fatal(err)
		}
		if data, err := root.ReadFile("pdfium.dll"); err != nil || string(data) != value {
			test.Fatalf("failed to replace the cached library: %q, %v", data, err)
		}
		if file, err := verifiedDLL(filepath.Join(root.Name(), "pdfium.dll")); err == nil {
			file.Close()
			test.Fatal("unverified DLL accepted")
		}
	}
}
