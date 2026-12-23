package main

import (
	"path/filepath"
	"slices"
	"testing"

	"x-printer/assets"
	"x-printer/internal/controls"

	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

func TestLanguageMenu(t *testing.T) {
	if assets.Icons()["Languages"] == "" {
		t.Fatal("missing language button icon")
	}
	local, err := openStore(filepath.Join(t.TempDir(), "station.sqlite3"))
	if err != nil {
		t.Fatal(err)
	}
	defer local.close()
	app := testPanel(&station{local: local}, testProfile())
	app.logo, err = ui.ParseSVG(assets.BrandMark)
	if err != nil {
		t.Fatal(err)
	}
	app.maximized = ui.NewSignal(false)
	app.autoStart = ui.NewSignal(false)
	app.device = ui.NewSignal("Unsaved")
	app.token = ui.NewSignal("")
	app.devices = ui.NewSignalFunc([]printer(nil), slices.Equal[[]printer])
	app.preferences.Set(preferences{Language: "en", Theme: "dark"})
	window := ui.NewTester(app.view, 640, 420)
	defer window.Close()
	click := func(label string) {
		t.Helper()
		if err := window.Click(label); err != nil {
			t.Fatal(err)
		}
	}
	check := func(language, settings, quit string) {
		t.Helper()
		if _, ok := window.Find(settings); !ok {
			t.Fatalf("missing %q in %v", settings, window.Texts())
		}
		items := app.trayItems()
		if items[len(items)-1].Label != quit || app.device.Peek() != "Unsaved" {
			t.Fatal("unexpected tray language or lost device edit")
		}
		if got, err := local.preferences(); err != nil || got != (preferences{Language: language, Theme: "dark"}) {
			t.Fatalf("unexpected saved preferences %+v, %v", got, err)
		}
	}
	click("Language")
	click(chinese["Simplified Chinese"])
	check("zh", chinese["Station settings"], chinese["Quit"])
	click(chinese["Language"])
	click("English")
	check("en", "Station settings", "Quit")
}

func TestPreferencesSurviveRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "station.sqlite3")
	local, err := openStore(path)
	if err != nil {
		t.Fatal(err)
	}
	initial, err := local.preferences()
	if err != nil || initial != (preferences{Theme: "system"}) {
		local.close()
		t.Fatalf("unexpected defaults %+v, %v", initial, err)
	}
	want := preferences{Language: "zh", Theme: "dark"}
	err = local.savePreferences(want)
	local.close()
	if err != nil {
		t.Fatal(err)
	}
	reopened, err := openStore(path)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.close()
	if err := reopened.save(testProfile()); err != nil {
		t.Fatal(err)
	}
	if got, err := reopened.preferences(); err != nil || got != want {
		t.Fatalf("unexpected restored preferences %+v, %v", got, err)
	}
}

func TestSystemAppearance(t *testing.T) {
	window := ui.NewTester(func() {
		ui.Row().Style(style.Width(style.Fill), style.Height(style.Fill), style.Background(controls.Paper)).Children(func() {
			ui.Box().Style(style.Width(32), style.Height(32), style.Background(controls.Ink))
		})
	}, 64, 32)
	defer window.Close()
	for _, dark := range []bool{false, true, false} {
		window.SetDark(dark)
		frame := window.Image()
		ink, paper := frame.RGBAAt(16, 16), frame.RGBAAt(48, 16)
		if dark && (paper.R > 32 || ink.R < 220) || !dark && (paper.R < 240 || ink.R > 32) {
			t.Fatalf("dark=%t ink=%v paper=%v", dark, ink, paper)
		}
	}
}
