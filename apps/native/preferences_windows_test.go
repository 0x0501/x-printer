package main

import (
	"path/filepath"
	"testing"

	"x-printer/internal/controls"

	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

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
