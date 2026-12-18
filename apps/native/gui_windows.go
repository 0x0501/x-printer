package main

import (
	"context"
	"errors"
	"log"
	"slices"
	"strings"

	"x-printer/assets"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
)

type panel struct {
	station             *station
	profile             config
	background, install bool
	ctx                 context.Context
	power               chan bool
	window              *mygo.Window
	tray                *mygo.Tray
	logo                *ui.Bitmap
	preferences         *ui.Signal[preferences]
	state               *ui.Signal[*status]
	devices             *ui.Signal[[]printer]
	enabled, history    *ui.Signal[bool]
	configured          *ui.Signal[bool]
	maximized           *ui.Signal[bool]
	records             *ui.Signal[[]record]
	selected            map[string]*ui.Signal[bool]
	url, device, token  *ui.Signal[string]
	tokenVisible        *ui.Signal[bool]
	quitting            bool
}

type action int

const (
	saveSettings action = iota
	togglePrinting
	installStation
)

func (app *panel) send(command action) {
	next := app.profile
	if command == togglePrinting {
		next.Enabled = !next.Enabled
	} else {
		names := []string{}
		for _, item := range app.state.Get().Printers {
			if selected := app.selected[item.Name]; selected != nil && selected.Get() {
				names = append(names, item.Name)
			}
		}
		next = config{strings.TrimSpace(app.url.Get()), strings.TrimSpace(app.device.Get()), strings.TrimSpace(app.token.Get()), names, command == saveSettings || app.profile.Enabled}
	}
	_, err := newAPI(next)
	if err != nil {
		err = errors.New("Check connection settings")
	} else if len(next.Printers) == 0 {
		err = errors.New("Select at least one printer.")
	} else {
		err = app.station.local.save(next)
	}
	if err != nil {
		app.station.update(func(state *status) { state.Warning = err.Error() })
		return
	}
	app.tokenVisible.Set(false)
	if command == installStation {
		app.install = true
		mygo.App.Quit()
		return
	}
	app.station.update(func(state *status) {
		state.Warning, state.Activity = "", notice{}
		state.Connection, state.Online = notice{key: "Connecting…"}, false
	})
	app.profile = next
	app.configured.Set(true)
	app.enabled.Set(next.Enabled)
	app.station.restart(next)
	if app.power != nil {
		app.power <- next.Enabled
	}
}

func (app *panel) syncMaximized() {
	app.maximized.Set(app.window.IsMaximized())
}

func (app *panel) toggleMaximize() {
	app.window.ToggleMaximize()
	app.syncMaximized()
}

func (app *panel) init() {
	app.url = ui.NewSignal(app.profile.URL)
	app.device = ui.NewSignal(app.profile.Device)
	app.token = ui.NewSignal(app.profile.Token)
	app.tokenVisible = ui.NewSignal(false)
	app.enabled = ui.NewSignal(app.profile.Enabled)
	app.configured = ui.NewSignal(len(app.profile.Printers) > 0)
	app.history = ui.NewSignal(false)
	app.maximized = ui.NewSignal(false)
	initial := app.station.snapshot()
	app.state = ui.NewSignal(&initial)
	app.devices = ui.NewSignalFunc(initial.Printers, slices.Equal[[]printer])
	app.records = ui.NewSignalFunc(initial.History, slices.Equal[[]record])
	app.selected = map[string]*ui.Signal[bool]{}
	for _, name := range app.profile.Printers {
		app.selected[name] = ui.NewSignal(true)
	}
	var err error
	if app.logo, err = ui.DecodeBitmap(assets.Logo); err != nil {
		log.Fatal(err)
	}
	font, err := assets.Geist()
	if err == nil {
		err = ui.RegisterFont(font, "Geist")
	}
	if err != nil {
		log.Printf("Using system font: %v", err)
	}
	app.window = mygo.NewWindow(mygo.WindowOptions{
		Title: "X Printer", Width: 808, Height: 624, MinWidth: 640, MinHeight: 420,
		Frameless: true, Hidden: app.background && len(app.profile.Printers) > 0,
		BackgroundColor: "light-dark(#ffffff, #111111)",
		Content: ui.View(func() {
			ui.DynamicOn(func() string { return app.preferences.Get().Language }, func(string) { app.view() })
		}),
	})
	app.syncMaximized()
	app.window.OnMaximize(app.syncMaximized)
	app.window.OnUnmaximize(app.syncMaximized)
	app.window.OnRestore(app.syncMaximized)
	app.window.OnHide(func() { app.tokenVisible.Set(false) })
	app.window.OnMinimize(func() { app.tokenVisible.Set(false) })
	bindWindowIcons(app.window)
	mygo.App.OnBeforeQuit(func(*mygo.QuitEvent) { app.quitting = true })
	app.window.OnClose(func(event *mygo.CloseEvent) {
		if !app.quitting {
			event.PreventDefault()
			app.window.Hide()
		}
	})
	show := func() { app.window.Show(); app.window.Focus() }
	app.tray, err = mygo.NewTray(mygo.TrayOptions{Icon: trayIcon(), ToolTip: "X Printer"})
	if err != nil {
		log.Fatal(err)
	}
	if app.station.system.testName != "" {
		bounds := app.tray.Bounds()
		log.Printf("Windows tray icon bounds: %d x %d", bounds.Width, bounds.Height)
	}
	app.tray.OnClick(show)
	app.tray.OnRightClick(func() {
		app.tray.SetMenu(mygo.NewMenu([]*mygo.MenuItem{
			{Label: app.tr("Open X Printer"), Click: func(*mygo.MenuItem, *mygo.Window) { show() }},
			{Label: app.toggleLabel(), Click: func(*mygo.MenuItem, *mygo.Window) { app.send(togglePrinting) }},
			mygo.Separator(),
			{Label: app.tr("Quit"), Click: func(*mygo.MenuItem, *mygo.Window) { mygo.App.Quit() }},
		}))
		defer app.tray.SetMenu(nil)
		app.tray.PopUpMenu()
	})
	stopWatching := mygo.Screen.OnDisplaysChanged(func() {
		if err := app.tray.SetIcon(trayIcon(), false); err != nil {
			log.Printf("Updating tray icon: %v", err)
		}
	})
	mygo.App.OnWillQuit(func(*mygo.QuitEvent) {
		stopWatching()
		app.tray.Destroy()
	})
	go func() {
		for {
			select {
			case <-app.ctx.Done():
				return
			case <-app.station.changed:
				mygo.RunOnMain(func() {
					snapshot := app.station.snapshot()
					app.devices.Set(snapshot.Printers)
					app.records.Set(snapshot.History)
					app.state.Set(&snapshot)
				})
			}
		}
	}()
}

func (app *panel) run() error {
	saved, err := app.station.local.preferences()
	if err != nil {
		log.Printf("Loading preferences: %v", err)
		saved = preferences{Theme: "system"}
	}
	app.preferences = ui.NewSignal(saved)
	mygo.Theme.SetSource(mygo.ThemeSource(saved.Theme))
	mygo.App.SetName("X Printer")
	mygo.App.WhenReady(app.init)
	return mygo.App.Run()
}
