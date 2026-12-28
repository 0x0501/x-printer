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

func TestPackGray(t *testing.T) {
	// Include narrow rows where the output stride can equal the input stride.
	for width := 1; width <= 9; width++ {
		const rows = 256
		buf := make([]byte, width*4*rows)
		for i := range width * rows {
			value := byte(i / width)
			buf[4*i], buf[4*i+1], buf[4*i+2] = value, value, value
		}
		packGray(buf, width)
		stride := (width + 3) &^ 3
		for y := range rows {
			for x := range stride {
				want := byte(y)
				if x >= width {
					want = 0
				}
				if got := buf[y*stride+x]; got != want {
					t.Fatalf("width %d (%d,%d) got %d, want %d", width, x, y, got, want)
				}
			}
		}
	}
}

func TestAllRGBToGray(t *testing.T) {
	const width = 256
	info := grayDIB(width)
	if info.size != 40 || info.bitsPerPixel != 8 || info.planes != 1 {
		t.Fatalf("invalid grayscale DIB header")
	}
	var row [width * 4]byte
	for r := range 256 {
		for g := range 256 {
			for b := range 256 {
				row[4*b], row[4*b+1], row[4*b+2] = byte(b), byte(g), byte(r)
			}
			packGray(row[:], width)
			for b := range 256 {
				rgb := info.palette[row[b]]
				// The palette must be neutral, with luma rounded to the nearest
				// intensity level and exact half steps rounded up.
				y := int(byte(rgb))
				delta := 1000*y - (299*r + 587*g + 114*b)
				if rgb != uint32(y)*0x010101 || delta <= -500 || delta > 500 {
					t.Fatalf("RGB(%d,%d,%d) mapped to #%06x", r, g, b, rgb)
				}
			}
		}
	}
}
