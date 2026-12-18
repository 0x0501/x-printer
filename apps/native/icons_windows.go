package main

import (
	"bytes"
	"image"
	"image/png"
	"log"
	"unsafe"

	"x-printer/assets"

	"github.com/egoist/mygo"
	"golang.org/x/image/draw"
	"golang.org/x/sys/windows"
)

var (
	user32      = windows.NewLazySystemDLL("user32.dll")
	windowDPI   = user32.NewProc("GetDpiForWindow")
	createIcon  = user32.NewProc("CreateIconFromResourceEx")
	destroyIcon = user32.NewProc("DestroyIcon")
	sendMessage = user32.NewProc("SendMessageW")
)

const (
	smallIconSize   = 16
	taskbarIconSize = 24
)

func iconSizes(dpi uintptr) [2]int {
	pixels := func(size int) int { return (size*int(dpi) + 48) / 96 }
	return [2]int{pixels(smallIconSize), 2 * pixels(taskbarIconSize)}
}

func iconPNG(size int) ([]byte, error) {
	source, err := png.Decode(bytes.NewReader(assets.Logo))
	if err != nil {
		return nil, err
	}
	scaled := image.NewRGBA(image.Rect(0, 0, size, size))
	draw.CatmullRom.Scale(scaled, scaled.Bounds(), source, source.Bounds(), draw.Src, nil)
	var data bytes.Buffer
	err = png.Encode(&data, scaled)
	return data.Bytes(), err
}

func trayIcon() []byte {
	size := int(mygo.Screen.PrimaryDisplay().ScaleFactor*smallIconSize + 0.5)
	if size < 1 {
		return assets.Tray
	}
	data, err := iconPNG(size)
	if err != nil {
		log.Printf("Scaling tray icon: %v", err)
		return assets.Tray
	}
	return data
}

type windowIcons [2]uintptr

func (icons windowIcons) destroy() {
	for _, handle := range icons {
		if handle != 0 {
			destroyIcon.Call(handle)
		}
	}
}

func newIcon(size int) (uintptr, error) {
	data, err := iconPNG(size)
	if err != nil {
		return 0, err
	}
	handle, _, err := createIcon.Call(uintptr(unsafe.Pointer(&data[0])), uintptr(len(data)), 1, 0x30000, uintptr(size), uintptr(size), 0)
	if handle == 0 {
		return 0, err
	}
	return handle, nil
}

func newWindowIcons(dpi uintptr) (windowIcons, error) {
	var icons windowIcons
	for kind, size := range iconSizes(dpi) {
		handle, err := newIcon(size)
		if err != nil {
			icons.destroy()
			return windowIcons{}, err
		}
		icons[kind] = handle
	}
	return icons, nil
}

func bindWindowIcons(window *mygo.Window) {
	const wmSetIcon = 0x0080
	hwnd := window.NativeHandle()
	hasWindowDPI := windowDPI.Find() == nil
	var current windowIcons
	var currentDPI uintptr
	refresh := func() {
		dpi := uintptr(96)
		if hasWindowDPI {
			dpi, _, _ = windowDPI.Call(hwnd)
		}
		if dpi == 0 || dpi == currentDPI {
			return
		}
		next, err := newWindowIcons(dpi)
		if err != nil {
			log.Printf("Creating window icons: %v", err)
			return
		}
		previous := current
		current, currentDPI = next, dpi
		for kind, handle := range current {
			sendMessage.Call(hwnd, wmSetIcon, uintptr(kind), handle)
		}
		previous.destroy()
	}
	refresh()
	window.OnMove(refresh)
	window.OnResize(refresh)
	window.OnShow(refresh)
	window.OnClosed(func() { current.destroy() })
}
