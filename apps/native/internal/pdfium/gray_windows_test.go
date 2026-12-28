package pdfium

import (
	"context"
	"errors"
	"runtime"
	"testing"
	"unsafe"
)

func TestGrayPrinterFallback(t *testing.T) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	// The HP printer returned zero on the first 881-line band. Exercise an
	// odd width, nonzero margins and a final band shorter than one RGB strip.
	const width, lines, left, top = 4759, 881, 3, 7
	const stride, w, h = (width + 3) &^ 3, width + 2*left, top + lines + 3
	dc, _, _ := gdi.NewProc("CreateCompatibleDC").Call(0)
	if dc == 0 {
		t.Fatal("CreateCompatibleDC")
	}
	defer gdi.NewProc("DeleteDC").Call(dc)
	header := [10]int32{40, w, -h, 32<<16 | 1}
	var bits *uint32
	bitmap, _, err := createDIBSection.Call(dc, uintptr(unsafe.Pointer(&header)), 0, uintptr(unsafe.Pointer(&bits)), 0, 0)
	if bitmap == 0 {
		t.Fatal(err)
	}
	defer deleteObject.Call(bitmap)
	selectObject := gdi.NewProc("SelectObject")
	prev, _, _ := selectObject.Call(dc, bitmap)
	if prev == 0 {
		t.Fatal("SelectObject")
	}
	defer selectObject.Call(dc, prev)
	pixels := unsafe.Slice(bits, w*h)
	clear(pixels)
	emf, _, _ := gdi.NewProc("CreateEnhMetaFileW").Call(0, 0, 0, 0)
	if emf == 0 {
		t.Fatal("CreateEnhMetaFileW")
	}
	defer func() {
		file, _, _ := gdi.NewProc("CloseEnhMetaFile").Call(emf)
		if file == 0 {
			t.Error("CloseEnhMetaFile")
			return
		}
		gdi.NewProc("DeleteEnhMetaFile").Call(file)
	}()
	indexed, next := 0, top
	send := func(dc uintptr, x, y int, info *grayBitmapInfo, data []byte) int32 {
		if info.bitsPerPixel == 8 {
			indexed++
			if info.height != -lines || y != top {
				t.Fatal("retried indexed transfer")
			}
			return 0
		}
		if x != left || y != next || info.bitsPerPixel != 24 || info.height <= 0 ||
			len(data) != int(info.bytes) || len(data) > 512<<10 {
			t.Fatalf("unexpected strip (%d,%d) depth=%d rows=%d bytes=%d", x, y, info.bitsPerPixel, info.height, len(data))
		}
		next += int(info.height)
		if got := sendDIB(emf, x, y, info, data); got != info.height {
			t.Fatalf("EMF recorded %d of %d lines", got, info.height)
		}
		return sendDIB(dc, x, y, info, data)
	}
	gray := make([]byte, stride*(h-top))
	for i := range gray {
		gray[i] = byte(i + i/stride)
	}
	doc, info := Document{}, grayDIB(width)
	for _, band := range []struct{ y, n int }{{0, lines}, {lines, 3}} {
		if err := doc.writeGray(t.Context(), dc, left, top+band.y, band.n, &info, gray[band.y*stride:], send); err != nil {
			t.Fatal(err)
		}
	}
	if ok, _, _ := gdi.NewProc("GdiFlush").Call(); ok == 0 || indexed != 1 || next != h {
		t.Fatalf("flush=%d indexed=%d next=%d", ok, indexed, next)
	}
	for i, p := range pixels {
		x, y := i%w, i/w
		var want uint32
		if x >= left && x < left+width && y >= top {
			want = 0x010101 * uint32(gray[(y-top)*stride+x-left])
		}
		if got := p & 0xffffff; got != want {
			t.Fatalf("(%d,%d) RGB #%06x, want #%06x", x, y, got, want)
		}
	}
}

func TestGrayPrinterWriteErrors(t *testing.T) {
	for _, tc := range []struct {
		name    string
		results []int32
		cancel  bool
	}{
		{"indexed short", []int32{1}, false},
		{"indexed error", []int32{-1}, false},
		{"both zero", []int32{0, 0}, false},
		{"RGB short", []int32{0, 1}, false},
		{"RGB error", []int32{0, -1}, false},
		{"cancel after zero", []int32{0}, true},
		{"cancel between strips", []int32{0, 32}, true},
		{"short second strip", []int32{0, 32, 1}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			const width, lines = 5400, 100
			doc, info := Document{}, grayDIB(width)
			calls := 0
			send := func(_ uintptr, _, _ int, header *grayBitmapInfo, _ []byte) int32 {
				if calls >= len(tc.results) || (calls == 0) != (header.bitsPerPixel == 8) {
					t.Fatalf("unexpected call %d at depth %d", calls, header.bitsPerPixel)
				}
				result := tc.results[calls]
				calls++
				if tc.cancel && calls == len(tc.results) {
					cancel()
				}
				return result
			}
			err := doc.writeGray(ctx, 0, 0, 0, lines, &info, make([]byte, width*lines), send)
			if err == nil || errors.Is(err, context.Canceled) != tc.cancel || calls != len(tc.results) {
				t.Fatalf("calls=%d error=%v", calls, err)
			}
		})
	}
}
