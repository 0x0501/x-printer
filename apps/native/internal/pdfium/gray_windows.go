package pdfium

import (
	"context"
	"errors"
	"fmt"
	"runtime"
	"unsafe"

	"golang.org/x/sys/windows"
)

var setDIBitsToDevice = windows.NewLazySystemDLL("gdi32.dll").NewProc("SetDIBitsToDevice")

// BITMAPINFO with a literal, 256-entry RGBQUAD grayscale palette.
type grayBitmapInfo struct {
	size                 uint32
	width, height        int32
	planes, bitsPerPixel uint16
	compression, bytes   uint32
	xPerMeter, yPerMeter int32
	used, important      uint32
	palette              [256]uint32
}

func grayDIB(width int) grayBitmapInfo {
	info := grayBitmapInfo{width: int32(width), planes: 1, bitsPerPixel: 8}
	info.size = uint32(unsafe.Offsetof(info.palette))
	for i := range info.palette {
		info.palette[i] = uint32(i) * 0x010101
	}
	return info
}

// FPDF_GRAYSCALE converts some images before PDFium removes a colored /Matte.
// Compose on white first, then send only gray samples to the printer at its DPI.
func (document *Document) renderGray(ctx context.Context, dc, page uintptr, left, top, width, height int) error {
	const maxBandBytes = 16 << 20
	if width > maxBandBytes/4 {
		return errors.New("print row exceeds bitmap buffer")
	}
	rows := min(height, maxBandBytes/(4*width))
	size := 4 * width * rows
	if len(document.band) < size {
		document.band = make([]byte, size)
	}
	info := grayDIB(width)
	for y := 0; y < height; y += rows {
		if err := ctx.Err(); err != nil {
			return err
		}
		lines := min(rows, height-y)
		pixels := document.band[:4*width*lines]
		if err := document.renderBand(ctx, page, width, height, y, lines, pixels); err != nil {
			return err
		}
		packGray(pixels, width)
		if err := ctx.Err(); err != nil {
			return err
		}
		info.height = -int32(lines) // top-down, one independent DIB per band
		written, _, err := setDIBitsToDevice.Call(dc, uintptr(left), uintptr(top+y),
			uintptr(width), uintptr(lines), 0, 0, 0, uintptr(lines),
			uintptr(unsafe.Pointer(&pixels[0])), uintptr(unsafe.Pointer(&info)), 0)
		if int32(written) != int32(lines) {
			return fmt.Errorf("SetDIBitsToDevice at row %d wrote %d of %d lines: %w", y, int32(written), lines, err)
		}
	}
	return nil
}

// IFSDK_PAUSE v1. Yield at PDFium's pause points to check cancellation.
var renderPause = struct {
	version           int32
	needToPause, user uintptr
}{version: 1, needToPause: windows.NewCallbackCDecl(func(uintptr) uintptr { return 1 })}

func (document *Document) renderBand(ctx context.Context, page uintptr, width, height, y, lines int, pixels []byte) error {
	const bgrx, more, done = 3, 1, 2
	for i := range pixels {
		pixels[i] = 255
	}
	var pinned runtime.Pinner
	pinned.Pin(&pixels[0])
	defer pinned.Unpin()
	bitmap, _, _ := document.procs["FPDFBitmap_CreateEx"].Call(uintptr(width), uintptr(lines),
		bgrx, uintptr(unsafe.Pointer(&pixels[0])), uintptr(4*width))
	if bitmap == 0 {
		return errors.New("FPDFBitmap_CreateEx failed")
	}
	defer document.procs["FPDFBitmap_Destroy"].Call(bitmap)
	// Keep the full page transform so successive clips share the same origin.
	status, _, _ := document.procs["FPDF_RenderPageBitmap_Start"].Call(bitmap, page, 0,
		uintptr(-y), uintptr(width), uintptr(height), 0, printFlags, uintptr(unsafe.Pointer(&renderPause)))
	defer document.procs["FPDF_RenderPage_Close"].Call(page)
	for int32(status) == more {
		if err := ctx.Err(); err != nil {
			return err
		}
		status, _, _ = document.procs["FPDF_RenderPage_Continue"].Call(page, uintptr(unsafe.Pointer(&renderPause)))
	}
	if int32(status) != done {
		return fmt.Errorf("PDFium bitmap rendering at row %d returned status %d", y, status)
	}
	return nil
}

// Compact BGRx in place to one BT.601 luma byte per pixel. DIB rows
// are DWORD-aligned, so the output never overtakes unread input.
func packGray(pixels []byte, width int) {
	stride := (width + 3) &^ 3
	for src, dst := 0, 0; src < len(pixels); dst += stride {
		for x := range width {
			b, g, r := int(pixels[src]), int(pixels[src+1]), int(pixels[src+2])
			pixels[dst+x] = byte((299*r + 587*g + 114*b + 500) / 1000)
			src += 4
		}
		clear(pixels[dst+width : dst+stride])
	}
}
