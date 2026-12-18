package main

import (
	"bytes"
	"image"
	"image/png"
	"testing"
)

func TestWindowIcons(t *testing.T) {
	for _, test := range []struct {
		dpi        uintptr
		small, big int
	}{
		{96, 16, 48}, {120, 20, 60}, {144, 24, 72}, {168, 28, 84},
		{192, 32, 96}, {240, 40, 120}, {288, 48, 144}, {384, 64, 192},
	} {
		sizes := iconSizes(test.dpi)
		if sizes != [2]int{test.small, test.big} {
			t.Fatalf("unexpected icon sizes at %d DPI: %v", test.dpi, sizes)
		}
		icons, err := newWindowIcons(test.dpi)
		if err != nil {
			t.Fatalf("creating icons at %d DPI: %v", test.dpi, err)
		}
		icons.destroy()
	}
}

func TestIconEdges(t *testing.T) {
	for _, size := range []int{16, 20, 24, 28, 32, 48, 60, 72, 84, 96} {
		data, err := iconPNG(size)
		if err != nil {
			t.Fatal(err)
		}
		icon, err := png.Decode(bytes.NewReader(data))
		if err != nil {
			t.Fatal(err)
		}
		if icon.Bounds() != image.Rect(0, 0, size, size) {
			t.Fatalf("expected %dpx icon, got %v", size, icon.Bounds())
		}
		_, _, _, corner := icon.At(0, 0).RGBA()
		red, green, blue, alpha := icon.At(size/2, 0).RGBA()
		if corner != 0 || red&green&blue&alpha != 0xffff {
			t.Errorf("%dpx icon lost its rounded white background", size)
		}
		shades := map[uint32]bool{}
		for row := range size {
			for col := range size {
				red, _, blue, alpha := icon.At(col, row).RGBA()
				if alpha == 0xffff && blue > red {
					shades[red] = true
				}
			}
		}
		if len(shades) < 16 {
			t.Errorf("%dpx icon has only %d shades along the purple edges", size, len(shades))
		}
	}
}
