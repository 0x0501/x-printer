package main

import (
	"fmt"
	"log"

	"x-printer/assets"
	"x-printer/internal/controls"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
	"golang.org/x/sys/windows"
)

type preferences struct {
	Language, Theme string
}

var themes = map[string]struct{ label, icon, next string }{
	"system": {"Auto", "SunMoon", "light"},
	"light":  {"Light", "Sun", "dark"},
	"dark":   {"Dark", "Moon", "system"},
}

var chinese = assets.Chinese()
var systemLanguage = "en"

func init() {
	language, _, _ := windows.NewLazySystemDLL("kernel32.dll").NewProc("GetUserDefaultUILanguage").Call()
	if language&0x3ff == 4 {
		systemLanguage = "zh"
	}
}

func (app *panel) language() string {
	if language := app.preferences.Peek().Language; language != "" {
		return language
	}
	return systemLanguage
}

func (app *panel) tr(key string) string {
	if app.language() == "zh" && chinese[key] != "" {
		return chinese[key]
	}
	return key
}

func (app *panel) savePreferences(next preferences) {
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
	ui.Row().Style(style.Align(style.Center), style.Gap(controls.Unit), style.NoShrink(true)).Children(func() {
		controls.PreferenceMenu("language", "Languages", app.tr("Language"), app.language(),
			[]controls.Choice{
				{Value: "zh", Label: chinese["Simplified Chinese"]},
				{Value: "en", Label: "English"},
			}, func(value string) {
				next := app.preferences.Peek()
				next.Language = value
				app.savePreferences(next)
			})
		controls.IconButton("theme", func() string {
			return themes[app.preferences.Get().Theme].icon
		}, func() string {
			mode := themes[app.preferences.Get().Theme]
			return fmt.Sprintf(app.tr("Theme · %s, switch to %s"), app.tr(mode.label), app.tr(themes[mode.next].label))
		}).OnClick(func() {
			next := app.preferences.Peek()
			next.Theme = themes[next.Theme].next
			app.savePreferences(next)
		})
		ui.Box().Style(style.Width(1), style.Height(20), style.Margin(0, controls.Field), style.Background(controls.Border))
	})
}
