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
	"golang.org/x/sys/windows"
)

type panel struct {
	station             *station
	profile             *ui.Signal[*config]
	background          bool
	simulated           bool
	ctx                 context.Context
	control             *backgroundControl
	autoStart, changing *ui.Signal[bool]
	installOnOpen       bool
	refreshService      bool
	setupHint           *ui.Signal[string]
	setupDone           chan struct{}
	window              *mygo.Window
	tray                *mygo.Tray
	logo                *ui.SVG
	preferences         *ui.Signal[preferences]
	state               *ui.Signal[*status]
	devices             *ui.Signal[[]printer]
	history             *ui.Signal[bool]
	maximized           *ui.Signal[bool]
	records             *ui.Signal[[]record]
	selected            map[string]*ui.Signal[bool]
	url, device, token  *ui.Signal[string]
	tokenVisible        *ui.Signal[bool]
	formError           *ui.Signal[string]
	quitting            bool
	updates             *updateDialog
}

type action int

const (
	saveSettings action = iota
	togglePrinting
)

func serviceMessage(err error) string {
	if errors.Is(err, windows.ERROR_CANCELLED) {
		return "Administrator approval was canceled. Select again to retry."
	}
	return "Could not change background printing. Check setup.log and administrator permissions."
}

func (app *panel) changeBackground() {
	if app.control == nil || app.changing.Peek() {
		return
	}
	app.changing.Set(true)
	app.setupHint.Set("")
	enable, profile := app.autoStart.Peek(), *app.profile.Peek()
	refresh := app.refreshService
	app.refreshService = false
	done := make(chan struct{})
	app.setupDone = done
	go func() {
		err := app.control.change(profile, enable, refresh)
		err = errors.Join(err, app.control.start(app.ctx, profile))
		close(done)
		mygo.RunOnMain(func() {
			app.autoStart.Set(app.control.active)
			app.changing.Set(false)
			if err != nil {
				log.Printf("Switching background printing: %v", err)
				app.setupHint.Set(serviceMessage(err))
				if app.background {
					app.showWindow()
				}
			}
		})
	}()
}

func (app *panel) printerSelection(name string) *ui.Signal[bool] {
	if app.selected[name] == nil {
		app.selected[name] = ui.NewSignal(slices.Contains(app.profile.Peek().Printers, name))
	}
	return app.selected[name]
}

func (app *panel) updatePrinters(items []printer) {
	saved := app.profile.Peek()
	if app.url == nil && len(items) == 1 && len(saved.Printers) == 0 && len(app.selected) == 0 && !saved.Enabled {
		initial := *saved
		initial.Printers = []string{items[0].Name}
		app.profile.Set(&initial)
	}
	rows := slices.Clone(items)
	for i, item := range rows {
		rows[i].Windows = nil
		if item.Fault == "" {
			rows[i].Fault = app.state.Peek().Connection.faults[item.Name]
		}
	}
	app.devices.Set(rows)
}

func (app *panel) hasEdits() bool {
	saved := app.profile.Get()
	if (app.url != nil && app.url.Get() != saved.URL) || app.device.Get() != saved.Device || app.token.Get() != saved.Token {
		return true
	}
	for _, item := range app.devices.Get() {
		if app.printerSelection(item.Name).Get() != slices.Contains(saved.Printers, item.Name) {
			return true
		}
	}
	return false
}

func (app *panel) clearFormError() {
	app.formError.Set("")
}

func (app *panel) restoreSettings() {
	saved := app.profile.Peek()
	app.tokenVisible.Set(false)
	if app.url != nil {
		app.url.Set(saved.URL)
	}
	app.device.Set(saved.Device)
	app.token.Set(saved.Token)
	for name, selected := range app.selected {
		selected.Set(slices.Contains(saved.Printers, name))
	}
	app.clearFormError()
}

func (app *panel) canTogglePrinting() bool {
	return app.state.Get().Connection.canToggle()
}

func (app *panel) send(command action) {
	if app.changing != nil && app.changing.Peek() || app.updates != nil && app.updates.locked() {
		return
	}
	next := *app.profile.Peek()
	if command == togglePrinting {
		if !app.canTogglePrinting() || next.validate() != nil {
			return
		}
		next.Enabled = !next.Enabled
	} else {
		if app.url != nil {
			next.URL = strings.TrimSpace(app.url.Peek())
		}
		next.Device = strings.TrimSpace(app.device.Peek())
		next.Token = strings.TrimSpace(app.token.Peek())
		next.Enabled = true
		next.Printers = nil
		for _, item := range app.devices.Peek() {
			if app.printerSelection(item.Name).Peek() {
				next.Printers = append(next.Printers, item.Name)
			}
		}
		if err := next.validate(); err != nil {
			app.formError.Set(err.Error())
			return
		}
	}
	if err := app.station.local.save(next); err != nil {
		log.Printf("Saving station settings: %v", err)
		if command == togglePrinting {
			app.station.update(func(state *status) { state.Warning = "Could not save settings" })
		} else {
			app.formError.Set("Could not save settings")
		}
		return
	}
	app.profile.Set(&next)
	if command == saveSettings {
		app.restoreSettings()
	} else {
		app.tokenVisible.Set(false)
	}
	if app.control == nil || !app.control.active {
		app.station.restart(next)
	}
}

func (app *panel) showWindow() {
	if !app.canTogglePrinting() {
		app.history.Set(false)
	}
	app.window.Show()
	app.window.Focus()
}

func (app *panel) trayItems() []*mygo.MenuItem {
	items := []*mygo.MenuItem{
		{Label: app.tr("Open X Printer"), Click: func(*mygo.MenuItem, *mygo.Window) { app.showWindow() }},
	}
	if app.canTogglePrinting() {
		items = append(items, &mygo.MenuItem{
			Label: app.toggleLabel(),
			Click: func(*mygo.MenuItem, *mygo.Window) { app.send(togglePrinting) },
		})
	}
	return append(items, mygo.Separator(), &mygo.MenuItem{
		Label: app.tr("Quit"), Click: func(*mygo.MenuItem, *mygo.Window) { mygo.App.Quit() },
	})
}

func (app *panel) syncMaximized() {
	app.maximized.Set(app.window.IsMaximized())
}

func (app *panel) toggleMaximize() {
	app.window.ToggleMaximize()
	app.syncMaximized()
}

func (app *panel) createWindow(title string, view func()) {
	profile := app.profile.Peek()
	app.autoStart = ui.NewSignal(app.installOnOpen || app.control != nil && app.control.active)
	app.changing = ui.NewSignal(false)
	app.setupHint = ui.NewSignal("")
	if releaseOrigin == "" {
		app.url = ui.NewSignal(profile.URL)
	}
	app.device = ui.NewSignal(profile.Device)
	app.token = ui.NewSignal(profile.Token)
	app.tokenVisible = ui.NewSignal(false)
	app.formError = ui.NewSignal("")
	app.history = ui.NewSignal(false)
	app.maximized = ui.NewSignal(false)
	initial := app.station.snapshot()
	app.state = ui.NewSignal(&initial)
	app.devices = ui.NewSignalFunc([]printer(nil), slices.Equal[[]printer])
	app.records = ui.NewSignalFunc(initial.History, slices.Equal[[]record])
	app.selected = map[string]*ui.Signal[bool]{}
	app.updatePrinters(initial.Printers)
	var err error
	if app.logo, err = ui.ParseSVG(assets.BrandMark); err != nil {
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
		Title: title, Width: 808, Height: 624, MinWidth: 640, MinHeight: 420,
		Frameless: true, Hidden: app.background && profile.validate() == nil,
		BackgroundColor: "light-dark(#ffffff, #111111)",
		Content:         ui.View(view),
	})
	app.syncMaximized()
	app.window.OnMaximize(app.syncMaximized)
	app.window.OnUnmaximize(app.syncMaximized)
	app.window.OnRestore(app.syncMaximized)
	app.window.OnHide(func() { app.tokenVisible.Set(false) })
	app.window.OnMinimize(func() { app.tokenVisible.Set(false) })
	bindWindowIcons(app.window)
}

func (app *panel) init() {
	app.createWindow(appName, app.view)
	mygo.App.OnBeforeQuit(func(event *mygo.QuitEvent) {
		if u := app.updates; u != nil {
			if u.phase.Peek() == installingUpdate && relaunchProgram == "" && !event.SessionEnding {
				event.PreventDefault()
				return
			}
			if u.cancel != nil {
				u.cancel()
			}
		}
		app.quitting = true
	})
	app.window.OnClose(func(event *mygo.CloseEvent) {
		if !app.quitting {
			event.PreventDefault()
			app.window.Hide()
		}
	})
	var err error
	app.tray, err = mygo.NewTray(mygo.TrayOptions{Icon: trayIcon(), ToolTip: appName})
	if err != nil {
		log.Fatal(err)
	}
	if system, ok := app.station.system.(printSystem); ok && system.testName != "" {
		bounds := app.tray.Bounds()
		log.Printf("Windows tray icon bounds: %d x %d", bounds.Width, bounds.Height)
	}
	app.tray.OnClick(app.showWindow)
	app.tray.OnRightClick(func() {
		app.tray.SetMenu(mygo.NewMenu(app.trayItems()))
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
	if app.installOnOpen {
		app.changeBackground()
	}
	go func() {
		for {
			select {
			case <-app.ctx.Done():
				return
			case <-app.station.changed:
				mygo.RunOnMain(func() {
					snapshot := app.station.snapshot()
					app.state.Set(&snapshot)
					app.updatePrinters(snapshot.Printers)
					app.records.Set(snapshot.History)
				})
			}
		}
	}()
}

func (app *panel) run(profile config) error {
	app.profile = ui.NewSignal(&profile)
	saved, err := app.station.local.preferences()
	if err != nil {
		log.Printf("Loading preferences: %v", err)
		saved = preferences{Theme: "system"}
	}
	app.preferences = ui.NewSignal(saved)
	mygo.Theme.SetSource(mygo.ThemeSource(saved.Theme))
	mygo.App.SetName(appName)
	mygo.App.WhenReady(app.init)
	err = mygo.App.Run()
	if app.updates != nil && app.updates.done != nil {
		<-app.updates.done
	}
	if app.setupDone != nil {
		<-app.setupDone
	}
	return err
}
