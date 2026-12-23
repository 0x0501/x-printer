package assets

import (
	"embed"
	"encoding/json"
)

const AppName = "X Printer"

//go:embed app-icon.png
var Logo []byte

//go:embed brand-mark.svg
var BrandMark []byte

//go:embed tray.png
var Tray []byte

//go:embed lucide.json
var icons []byte

//go:embed zh.json
var chinese []byte

//go:embed Geist-Variable.ttf Geist-LICENSE.txt
var typeface embed.FS

func Geist() ([]byte, error) { return typeface.ReadFile("Geist-Variable.ttf") }

func dictionary(data []byte) map[string]string {
	var values map[string]string
	if err := json.Unmarshal(data, &values); err != nil {
		panic(err)
	}
	return values
}

func Icons() map[string]string { return dictionary(icons) }

func Chinese() map[string]string { return dictionary(chinese) }
