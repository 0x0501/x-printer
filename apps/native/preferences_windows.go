package main

import (
	"fmt"
	"log"

	"x-printer/internal/controls"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

type preferences struct {
	Theme string
}

var themes = map[string]struct{ label, icon, next string }{
	"system": {"Auto", "SunMoon", "light"},
	"light":  {"Light", "Sun", "dark"},
	"dark":   {"Dark", "Moon", "system"},
}

func (app *panel) savePreferences(next preferences) {
	if app.changing != nil && app.changing.Peek() {
		return
	}
	current := app.preferences.Peek()
	if current == next {
		return
	}
	if err := app.station.local.savePreferences(next); err != nil {
		log.Printf("Saving preferences: %v", err)
		app.station.update(func(state *status) { state.Warning = "Could not save preferences" })
		return
	}
	if current.Theme != next.Theme {
		mygo.Theme.SetSource(mygo.ThemeSource(next.Theme))
	}
	app.preferences.Set(next)
	if app.state.Peek().Warning == "Could not save preferences" {
		app.station.update(func(state *status) { state.Warning = "" })
	}
}

func (app *panel) preferenceControls() {
	ui.Row().Style(controls.Sidebar, style.Align(style.Center), style.Gap(controls.Unit), style.Padding(0, controls.Group)).Children(func() {
		controls.IconButton("theme", func() string {
			return themes[app.preferences.Get().Theme].icon
		}, func() string {
			mode := themes[app.preferences.Get().Theme]
			return fmt.Sprintf("Theme · %s, switch to %s", mode.label, themes[mode.next].label)
		}).OnClick(func() {
			next := app.preferences.Peek()
			next.Theme = themes[next.Theme].next
			app.savePreferences(next)
		})
	})
}
