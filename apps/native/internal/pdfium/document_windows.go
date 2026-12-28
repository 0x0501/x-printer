package pdfium

import (
	"context"
	"errors"
	"fmt"
	"math"
	"path/filepath"
	"runtime"
	"unsafe"

	"golang.org/x/sys/windows"
)

var active = make(chan struct{}, 1)

type Document struct {
	handle   uintptr
	pages    int
	procs    map[string]*windows.Proc
	band     []byte
	rgbBands bool
}

func WithDocument(ctx context.Context, data []byte, print func(*Document) error) error {
	if len(data) == 0 {
		return errors.New("empty PDF")
	}
	select {
	case active <- struct{}{}:
		defer func() { <-active }()
	case <-ctx.Done():
		return ctx.Err()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	cache, err := windows.KnownFolderPath(windows.FOLDERID_LocalAppData, windows.KF_FLAG_CREATE)
	if err != nil {
		return err
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	library, err := loadLibrary(filepath.Join(cache, "x-printer", "pdfium", Build))
	if err != nil {
		return err
	}
	defer library.Release()
	procs := make(map[string]*windows.Proc)
	for _, name := range []string{
		"FPDF_InitLibrary", "FPDF_DestroyLibrary", "FPDF_GetLastError",
		"FPDF_LoadMemDocument64", "FPDF_CloseDocument", "FPDF_GetPageCount",
		"FPDF_GetPageSizeByIndexF", "FPDF_LoadPage", "FPDF_RenderPage", "FPDF_ClosePage",
		"FPDFBitmap_CreateEx", "FPDFBitmap_Destroy", "FPDF_RenderPageBitmap_Start",
		"FPDF_RenderPage_Continue", "FPDF_RenderPage_Close",
	} {
		procs[name], err = library.FindProc(name)
		if err != nil {
			return err
		}
	}
	procs["FPDF_InitLibrary"].Call()
	defer procs["FPDF_DestroyLibrary"].Call()
	var pinned runtime.Pinner
	pinned.Pin(&data[0])
	defer pinned.Unpin()
	handle, _, _ := procs["FPDF_LoadMemDocument64"].Call(uintptr(unsafe.Pointer(&data[0])), uintptr(len(data)), 0)
	if handle == 0 {
		code, _, _ := procs["FPDF_GetLastError"].Call()
		return fmt.Errorf("FPDF_LoadMemDocument64 failed (PDFium error %d)", code)
	}
	defer procs["FPDF_CloseDocument"].Call(handle)
	pages, _, _ := procs["FPDF_GetPageCount"].Call(handle)
	if int32(pages) <= 0 || pages > 200 {
		return fmt.Errorf("invalid PDF page count %d", int32(pages))
	}
	return print(&Document{handle: handle, pages: int(pages), procs: procs})
}

func (document *Document) Pages() int {
	return document.pages
}

type Area struct {
	Width, Height, DPIX, DPIY int
}

func (area Area) fit(width, height float64) (left, top, pixelsX, pixelsY int, err error) {
	if area.Width <= 0 || area.Height <= 0 || area.Width > math.MaxInt32 || area.Height > math.MaxInt32 ||
		area.DPIX <= 0 || area.DPIY <= 0 ||
		!(width > 0 && height > 0) || math.IsInf(width, 0) || math.IsInf(height, 0) {
		return 0, 0, 0, 0, errors.New("invalid page dimensions or printer resolution")
	}
	width *= float64(area.DPIX)
	height *= float64(area.DPIY)
	scale := min(float64(area.Width)/width, float64(area.Height)/height)
	pixelsX, pixelsY = int(math.Round(width*scale)), int(math.Round(height*scale))
	if pixelsX < 1 || pixelsY < 1 {
		return 0, 0, 0, 0, errors.New("empty print area")
	}
	return (area.Width - pixelsX) / 2, (area.Height - pixelsY) / 2, pixelsX, pixelsY, nil
}

const printFlags = 0x800 | 0x01 // FPDF_PRINTING | FPDF_ANNOT

func (document *Document) Render(ctx context.Context, dc uintptr, index int, area Area, color bool) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	var size struct{ Width, Height float32 }
	ok, _, _ := document.procs["FPDF_GetPageSizeByIndexF"].Call(document.handle, uintptr(index), uintptr(unsafe.Pointer(&size)))
	if ok == 0 {
		return errors.New("FPDF_GetPageSizeByIndexF failed")
	}
	left, top, width, height, err := area.fit(float64(size.Width), float64(size.Height))
	if err != nil {
		return err
	}
	page, _, _ := document.procs["FPDF_LoadPage"].Call(document.handle, uintptr(index))
	if page == 0 {
		code, _, _ := document.procs["FPDF_GetLastError"].Call()
		return fmt.Errorf("FPDF_LoadPage failed (PDFium error %d)", code)
	}
	defer document.procs["FPDF_ClosePage"].Call(page)
	if !color {
		return document.renderGray(ctx, dc, page, left, top, width, height)
	}
	ok, _, _ = document.procs["FPDF_RenderPage"].Call(dc, page, uintptr(left), uintptr(top),
		uintptr(width), uintptr(height), 0, printFlags)
	if ok == 0 {
		return errors.New("FPDF_RenderPage failed")
	}
	return nil
}
