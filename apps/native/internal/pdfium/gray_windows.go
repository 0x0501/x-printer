package pdfium

import (
	"context"
	"errors"
	"fmt"
	"runtime"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	gdi               = windows.NewLazySystemDLL("gdi32.dll")
	setDIBitsToDevice = gdi.NewProc("SetDIBitsToDevice")
	stretchDIBits     = gdi.NewProc("StretchDIBits")
	createDIBSection  = gdi.NewProc("CreateDIBSection")
	deleteObject      = gdi.NewProc("DeleteObject")
)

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
		if err := document.writeGray(ctx, dc, left, top+y, lines, &info, pixels, sendDIB); err != nil {
			return err
		}
	}
	return nil
}

type dibTransfer func(dc uintptr, left, top int, info *grayBitmapInfo, pixels []byte) int32

func sendDIB(dc uintptr, left, top int, info *grayBitmapInfo, pixels []byte) int32 {
	width := uintptr(info.width)
	if info.bitsPerPixel == 8 {
		lines := uintptr(-info.height)
		written, _, _ := setDIBitsToDevice.Call(dc, uintptr(left), uintptr(top),
			width, lines, 0, 0, 0, lines, uintptr(unsafe.Pointer(&pixels[0])), uintptr(unsafe.Pointer(info)), 0)
		return int32(written)
	}
	const srcCopy = 0x00cc0020
	lines := uintptr(info.height)
	written, _, _ := stretchDIBits.Call(dc, uintptr(left), uintptr(top), width, lines,
		0, 0, width, lines, uintptr(unsafe.Pointer(&pixels[0])), uintptr(unsafe.Pointer(info)), 0, srcCopy)
	return int32(written)
}

func (document *Document) writeGray(ctx context.Context, dc uintptr, left, top, lines int, info *grayBitmapInfo, gray []byte, send dibTransfer) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if !document.rgbBands {
		info.height = -int32(lines)
		written := send(dc, left, top, info, gray)
		if written == int32(lines) {
			return nil
		}
		if written != 0 {
			return fmt.Errorf("SetDIBitsToDevice at row %d wrote %d of %d lines", top, written, lines)
		}
		// Some printer DCs accept no rows of a top-down indexed DIB. Switch
		// this document to bottom-up truecolor within the same StartPage.
		document.rgbBands = true
	}
	return writeGrayRGB(ctx, dc, left, top, lines, int(info.width), gray, send)
}

func writeGrayRGB(ctx context.Context, dc uintptr, left, top, lines, width int, gray []byte, send dibTransfer) error {
	srcStride, dstStride := (width+3)&^3, (3*width+3)&^3
	rows := min(lines, max(1, (512<<10)/dstStride))
	rgb := grayBitmapInfo{width: int32(width), height: int32(rows),
		planes: 1, bitsPerPixel: 24, bytes: uint32(rows * dstStride)}
	rgb.size = uint32(unsafe.Offsetof(rgb.palette))
	// One Windows allocation keeps GDI's source in a single memory region
	// (KB4567569). Only the CPU writes these bits. No bitmap is selected.
	var bits *byte
	bitmap, _, err := createDIBSection.Call(0, uintptr(unsafe.Pointer(&rgb)), 0, uintptr(unsafe.Pointer(&bits)), 0, 0)
	if bitmap == 0 {
		return fmt.Errorf("CreateDIBSection for grayscale output: %w", err)
	}
	defer deleteObject.Call(bitmap)
	buf := unsafe.Slice(bits, rows*dstStride)
	for y := 0; y < lines; y += rows {
		if err := ctx.Err(); err != nil {
			return err
		}
		n := min(rows, lines-y)
		for i := range n {
			src := gray[(y+i)*srcStride:][:width]
			dst := buf[(n-1-i)*dstStride:][:dstStride]
			for x, v := range src {
				dst[3*x], dst[3*x+1], dst[3*x+2] = v, v, v
			}
			clear(dst[3*width:])
		}
		rgb.height, rgb.bytes = int32(n), uint32(n*dstStride)
		if err := ctx.Err(); err != nil {
			return err
		}
		if written := send(dc, left, top+y, &rgb, buf[:n*dstStride]); written != int32(n) {
			return fmt.Errorf("StretchDIBits 24-bit %dpx at row %d wrote %d of %d lines after SetDIBitsToDevice returned zero", width, top+y, written, n)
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
