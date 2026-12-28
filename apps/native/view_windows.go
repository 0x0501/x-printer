package main

import (
	"strconv"
	"time"

	"x-printer/internal/controls"

	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

func (app *panel) view() {
	ui.DynamicOn(func() string { return app.preferences.Get().Language }, func(string) { app.layout(app.footer) })
}

func (app *panel) layout(footer func()) {
	ui.Column().Style(style.Width(style.Fill), style.Height(style.Fill), style.Font("Geist"), style.Background(controls.Paper)).Children(func() {
		app.titleBar()
		controls.Divider()
		ui.Row().Style(style.Width(style.Fill), style.Grow(1), style.Basis(0), style.MinHeight(0)).Children(func() {
			app.navigation()
			ui.Column().Style(controls.Fill, style.Height(style.Fill)).Children(func() {
				ui.Show(app.history.Get, app.jobs, app.settings)
			})
		})
		controls.Divider()
		footer()
	})
}

func (link connection) heading(enabled bool) notice {
	switch link.state {
	case connecting:
		return notice{key: "Connecting…"}
	case disconnected:
		return notice{key: "Reconnecting…"}
	case unauthorized:
		return notice{key: "Offline"}
	case connected:
		if len(link.faults) > 0 {
			return notice{key: "Connected · Printer fault"}
		}
		if enabled && link.printers > 0 {
			return notice{key: "Connected printers", detail: strconv.Itoa(link.printers)}
		}
		return notice{key: "Connected to server"}
	default:
		return notice{key: "Not configured"}
	}
}

func (link connection) idleMessage(enabled bool) string {
	switch {
	case link.state == unconfigured:
		return "Set up the station to print"
	case link.state == connected && enabled && link.printers == 0:
		return "Waiting for a printer"
	default:
		return ""
	}
}

func (app *panel) titleBar() {
	ui.Row().Style(style.Width(style.Fill), style.Height(controls.CaptionSize),
		style.NoShrink(true)).Children(func() {
		ui.Row().DragWindow().Style(controls.Fill, style.Align(style.Center), style.Height(style.Fill)).Children(func() {
			ui.Row().Key("brand").Role(ui.RoleGroup).Label(appName).Style(controls.Sidebar, style.Align(style.Center),
				style.Padding(0, controls.Group), style.Gap(controls.Inset)).Children(func() {
				ui.Image(app.logo).Label(appName).Key("logo").Style(style.Width(controls.BrandSize), style.Height(controls.BrandSize), style.NoShrink(true))
				ui.Text(appName).Key("brand-name").Style(controls.Heading, style.FontSize(17), style.LetterSpacing(-.6), style.NoShrink(true))
			})
			ui.Box().Style(controls.Feedback, style.Margin(0, controls.Field, 0, controls.Section), style.Width(8), style.Height(8), style.Radius(4), style.NoShrink(true), style.Background(func() style.Color {
				if link := app.state.Get().Connection; link.state == connected {
					if len(link.faults) > 0 {
						return controls.Error
					}
					return controls.Success
				}
				return controls.Subtle
			}))
			ui.Text(func() string {
				info := app.state.Get().Connection.heading(app.profile.Get().Enabled)
				return info.format(app.tr(info.key))
			}).Key("connection").
				Style(controls.Fill, controls.Small, style.SingleLine(true))
		})
		controls.CaptionButton("minimize", func() string { return "Minus" }, func() string { return app.tr("Minimize") }, app.window.Minimize)
		controls.CaptionButton("maximize", func() string {
			if app.maximized.Get() {
				return "Copy"
			}
			return "Square"
		}, func() string {
			if app.maximized.Get() {
				return app.tr("Restore")
			}
			return app.tr("Maximize")
		}, app.toggleMaximize)
		controls.CaptionButton("hide", func() string { return "X" }, func() string { return app.tr("Hide to tray") }, app.window.Hide)
	})
}

func (app *panel) tab(key, icon, title string, history bool) {
	controls.NavigationItem(key, func() string { return icon }, func() string { return app.tr(title) },
		func() bool { return app.history.Get() == history }, func() {
			if history {
				app.tokenVisible.Set(false)
			}
			app.history.Set(history)
		})
}

func (app *panel) toggleLabel() string {
	if app.profile.Get().Enabled {
		return app.tr("Pause printing")
	}
	return app.tr("Resume printing")
}

func (app *panel) navigation() {
	ui.Column().Key("sidebar").Role(ui.RoleNavigation).Label(appName).Style(controls.Sidebar, style.Gap(controls.Unit),
		style.Padding(controls.Section, controls.Group, controls.Field), style.Background(controls.Surface)).Children(func() {
		app.tab("settings", "Settings2", "Station settings", false)
		app.tab("history", "ListChecks", "Job history", true)
	})
}

func field(label string, content func()) {
	ui.Column().Style(controls.Fill, style.Gap(controls.Field)).Children(func() {
		ui.Text(label).Style(controls.Label)
		content()
	})
}

func (app *panel) textField(key, label string, value *ui.Signal[string]) {
	field(label, func() { ui.TextInput(value).OnChange(app.clearFormError).Label(label).Key(key).Style(controls.Input) })
}

func (app *panel) tokenField() {
	label := app.tr("Device token")
	visible := app.tokenVisible
	field(label, func() {
		ui.Row().Style(controls.Input, style.Align(style.Center), style.Padding(0, 1, 0, controls.ButtonInset),
			style.FocusWithin(style.BorderColor(controls.Focus))).Children(func() {
			ui.TextInputBase(app.token).Password(func() bool { return !visible.Get() }).OnChange(app.clearFormError).Label(label).Key("token").
				Style(controls.Fill, style.Height(style.Fill), style.Overflow(style.Clip))
			controls.IconButton("token-visibility", func() string {
				if visible.Get() {
					return "EyeOff"
				}
				return "Eye"
			}, func() string {
				if visible.Get() {
					return app.tr("Hide device token")
				}
				return app.tr("Show device token")
			}).KeepFocus().OnClick(func() { visible.Set(!visible.Get()) })
		})
	})
}

func (app *panel) settings() {
	tr := app.tr
	ui.ScrollView().Style(style.Width(style.Fill), style.Grow(1)).Children(func() {
		ui.Column().Style(style.Width(style.Fill), style.Padding(controls.Section), style.Gap(controls.Section)).Children(func() {
			ui.Column().Style(style.Width(style.Fill), style.Gap(controls.Group)).Children(func() {
				ui.Text(tr("Connection")).Style(controls.Title)
				if app.url != nil {
					ui.Row().Style(controls.Row).Children(func() { app.textField("url", tr("Server URL"), app.url) })
				}
				ui.Row().Style(controls.Row, style.Gap(controls.Group)).Children(func() {
					app.textField("device", tr("Device name"), app.device)
					app.tokenField()
				})
				app.backgroundSetting()
			})
			controls.Divider()
			ui.Column().Style(style.Width(style.Fill), style.Gap(controls.Field)).Children(func() {
				ui.Text(tr("Local printers")).Style(controls.Heading)
				ui.Dynamic(app.printers)
				if app.simulated {
					ui.Text(tr("Simulation only · Jobs are saved as PDFs")).Style(controls.Small)
				}
			})
		})
	})
}

func (app *panel) backgroundSetting() {
	label := app.tr("Background printing")
	ui.CheckboxBase(app.autoStart).Key("background-printing").Label(label).
		Disabled(func() bool { return app.control == nil || app.changing.Get() }).OnChange(app.changeBackground).
		Style(controls.CheckboxRow, style.Margin(-controls.Field, -controls.Inset)).Children(func() {
		checkboxMark(app.autoStart)
		ui.Text(label).Style(controls.CheckboxLabel, style.NoShrink(true))
		ui.Text(func() string {
			switch {
			case app.control == nil:
				return app.tr("Service registration is disabled in automated tests.")
			case app.changing.Get():
				return app.tr("Updating the Windows service…")
			case app.setupHint.Get() != "":
				return app.tr(app.setupHint.Get())
			case app.autoStart.Get():
				return app.tr("Starts with Windows and prints even when nobody is signed in.")
			default:
				return app.tr("Print only while X Printer is open. Enabling requires administrator approval.")
			}
		}).Key("background-hint").Style(controls.Fill, controls.Small)
	})
}

func checkboxMark(selected *ui.Signal[bool]) {
	ui.Box().Style(controls.Feedback, style.Width(16), style.Height(16), style.Radius(4), style.Align(style.Center), style.Justify(style.Center),
		style.Dynamic(func() style.Attr {
			if selected.Get() {
				return style.Background(controls.Ink)
			}
			return style.Of(style.BorderWidth(1), style.BorderColor(controls.Muted))
		})).Children(func() {
		ui.Box().Style(controls.MarkFade, style.Opacity(func() float32 {
			if selected.Get() {
				return 1
			}
			return 0
		})).Children(func() { controls.Icon("Check", 12, controls.Paper) })
	})
}

func (app *panel) printers() {
	tr := app.tr
	items := app.devices.Get()
	if len(items) == 0 {
		ui.Text(tr("No silent printers available")).Style(controls.Small)
		return
	}
	for index, item := range items {
		selected := app.printerSelection(item.Name)
		mode, side := "Monochrome", "Simplex"
		if item.Color {
			mode = "Color"
		}
		if item.Duplex {
			side = "Duplex"
		}
		ui.CheckboxBase(selected).OnChange(app.clearFormError).Key("printer-" + strconv.Itoa(index)).Label(item.Name).
			Style(controls.CheckboxRow).Children(func() {
			checkboxMark(selected)
			ui.Text(item.Name).Tooltip(item.Name).Style(controls.Fill, controls.CheckboxLabel)
			if item.Fault != "" {
				label := "Printer fault"
				switch item.Fault {
				case "paper_jam":
					label = "Paper jam"
				case "paper_out":
					label = "Out of paper"
				case "offline":
					label = "Printer offline"
				}
				ui.Text(tr(label)).Style(controls.Small, style.TextColor(controls.Error), style.NoShrink(true))
			} else {
				ui.Text(tr(mode)+" · "+tr(side)).Style(controls.Small, style.NoShrink(true))
			}
		})
	}
}

func (app *panel) jobs() {
	ui.ScrollView().Style(style.Width(style.Fill), style.Grow(1)).Children(func() {
		ui.Column().Style(style.Width(style.Fill), style.Padding(controls.Section), style.Gap(controls.Section)).Children(func() {
			ui.Text(app.tr("Job history")).Style(controls.Title)
			table := ui.Column().Style(style.Width(style.Fill), style.BorderColor(controls.Border), style.BorderWidth(1), style.Radius(controls.Radius))
			size := table.Size()
			table.Children(func() {
				ui.DynamicOn(func() bool { return size.Get().Width < 520 }, func(compact bool) {
					ui.Dynamic(func() { app.historyRows(compact) })
				})
			})
		})
	})
}

func (item record) localTime() string {
	stamp, err := time.Parse(time.RFC3339Nano, item.JobTime)
	if err != nil {
		return "—"
	}
	return stamp.Local().Format(time.DateTime)
}

func (app *panel) historyRows(compact bool) {
	tr := app.tr
	history := app.records.Get()
	if len(history) == 0 {
		ui.Column().Style(style.Width(style.Fill), style.Align(style.Center), style.Padding(80, controls.Section), style.Gap(controls.Inset)).Children(func() {
			controls.Icon("History", 24, controls.Muted)
			ui.Text(tr("No jobs yet")).Key("empty").Style(controls.Small)
		})
		return
	}
	inset, fontSize := float32(controls.Group), 13
	numberWidth, timeWidth, statusWidth := 132, 136, 92
	if compact {
		inset, fontSize = controls.Field, 12
		numberWidth, timeWidth, statusWidth = 118, 76, 80
	}
	ui.Row().Style(controls.Row, style.Padding(controls.Field, inset), style.Background(controls.Surface)).Children(func() {
		ui.Text(tr("Job number")).Style(controls.Small, style.Width(numberWidth))
		ui.Text(tr("Job time")).Style(controls.Small, style.Width(timeWidth))
		ui.Text(tr("Printer")).Style(controls.Small, controls.Fill)
		ui.Text(tr("Status")).Style(controls.Small, style.Width(statusWidth))
	})
	for _, item := range history {
		controls.Divider()
		ui.Row().Style(controls.Row, style.Padding(controls.Inset, inset)).Children(func() {
			ui.Text(item.ID).Style(controls.Label, style.Font("monospace"), style.FontSize(fontSize), style.Width(numberWidth))
			ui.Text(item.localTime()).Style(controls.Small, style.FontSize(fontSize), style.Width(timeWidth))
			ui.Text(item.Printer).Tooltip(item.Printer).Style(controls.Small, style.FontSize(fontSize), controls.Fill, style.SingleLine(true))
			color := controls.Muted
			if item.Status == "Completed" && item.Detail == "" {
				color = controls.Success
			}
			label := tr(item.Status)
			if item.Detail != "" {
				label += " · " + tr(item.Detail)
			}
			ui.Row().Style(style.Align(style.Center), style.Gap(controls.Field), style.Width(statusWidth)).Children(func() {
				ui.Box().Style(style.Width(8), style.Height(8), style.Radius(4), style.Background(color), style.NoShrink(true))
				ui.Text(label).Style(controls.Label, style.FontSize(fontSize), controls.Fill)
			})
		})
	}
}

type issue struct {
	title, hint string
}

func (app *panel) currentIssue() issue {
	info := app.state.Get()
	warning := info.Warning
	if message := app.formError.Get(); message != "" && !app.history.Get() {
		warning = message
	}
	switch warning {
	case "Waiting for the Windows service":
		return issue{warning, "Check the X Printer service in Windows Services."}
	case "Could not save settings", "Could not save preferences":
		return issue{warning, "Check available disk space and write permissions, then try again."}
	case "Select at least one printer.":
		return issue{"No printer selected", warning}
	}
	switch {
	case warning != "":
		return issue{"Check connection settings", warning}
	case info.StorageFailed:
		return issue{"Printing paused", "Check disk space and write permissions, then restart the client."}
	case info.Connection.state == unauthorized:
		return issue{"Device authorization failed", "Check the device name and token. Ask your administrator for a new key if needed."}
	case info.Connection.state == disconnected:
		return issue{"Cannot connect to the server", info.Connection.hint}
	case info.DiscoveryFailed:
		return issue{"Printer discovery failed", "Check that the Windows Print Spooler is running."}
	case len(info.Connection.faults) > 0:
		return issue{"Printer fault", "Check the printer and its Windows queue. Device logs show the reported status."}
	case info.Activity.key == "Queue error":
		return issue{"Queue error", "Check job history and the printer status before submitting another copy."}
	case info.HistoryFailed:
		return issue{"Could not load job history", "Check available disk space and write permissions, then try again."}
	default:
		return issue{}
	}
}

func (app *panel) footerMessage() string {
	info := app.state.Get()
	if info.Activity.key != "" && info.Activity.key != "Queue error" {
		return info.Activity.format(app.tr(info.Activity.key))
	}
	return app.tr(info.Connection.idleMessage(app.profile.Get().Enabled))
}

func (app *panel) hasNotice() bool {
	return app.currentIssue().title != "" || app.footerMessage() != ""
}

func (app *panel) errorPopover(title string, compact func() bool) {
	open := ui.NewSignal(true)
	trigger := controls.GhostAction("issue", func() string { return "CircleAlert" }, func() string { return app.tr("Error details") },
		controls.DangerGhost, compact, func() { open.Set(!open.Peek()) })
	if !app.state.Peek().Connection.canToggle() {
		trigger.Style(style.Margin(0, 0, 0, -controls.Inset))
	}
	ui.PopoverBase(trigger, open, func(panel ui.Element) {
		panel.Key("error-popover").Label(app.tr(title)).Style(style.Width(320), style.Padding(controls.Inset),
			style.Radius(controls.Inset), style.Background(controls.Paper), style.Font("Geist"),
			style.BorderWidth(1), style.BorderColor(controls.Border),
			style.Shadow(style.BoxShadow{Y: 2, Blur: 12, Color: style.RGBA(0, 0, 0, .12)}))
		ui.Row().Style(controls.Row, style.Margin(-controls.Unit, 0, 0)).Children(func() {
			controls.Icon("CircleAlert", controls.Group, controls.Error)
			ui.Text(app.tr(title)).Key("issue-title").Style(controls.Fill, controls.Label, style.FontSize(14), style.FontWeight(style.Semibold))
			controls.IconButton("dismiss-issue", func() string { return "X" }, func() string { return app.tr("Dismiss") }).
				Style(style.Margin(0, -controls.Unit, 0, 0)).OnClick(func() { open.Set(false) })
		})
		ui.Text(func() string { return app.tr(app.currentIssue().hint) }).Key("issue-hint").
			Style(controls.Small, style.Width(style.Fill), style.Padding(0, controls.Field, controls.Unit, controls.Section))
	}, ui.Placement{Side: ui.SideTop, Align: style.Start, Offset: controls.Group})
}

func (app *panel) printingControls() {
	const labelWidth, noticeWidth = 40 * controls.Unit, 32 * controls.Unit
	row := ui.Row().Style(controls.Fill, style.Align(style.Center), style.Gap(controls.Inset))
	size := row.Size()
	row.Children(func() {
		ui.Show(app.canTogglePrinting, func() {
			compact := func() bool {
				width := size.Get().Width
				return width < labelWidth || (width < labelWidth+noticeWidth && app.hasNotice())
			}
			icon := func() string {
				if app.profile.Get().Enabled {
					return "Pause"
				}
				return "Play"
			}
			controls.GhostAction("toggle", icon, app.toggleLabel, controls.Ghost, compact, func() { app.send(togglePrinting) }).
				Style(style.Margin(0, 0, 0, -controls.Inset))
		})
		ui.DynamicOn(func() string { return app.currentIssue().title }, func(title string) {
			if title != "" {
				app.errorPopover(title, func() bool { return size.Get().Width < noticeWidth+controls.ButtonHeight+controls.Inset })
				return
			}
			ui.Text(app.footerMessage).Key("notice").Tooltip(app.footerMessage).
				Style(controls.Small, controls.Fill, style.MaxLines(2))
		})
	})
}

func (app *panel) footer() {
	tr := app.tr
	footer := ui.Row().Style(controls.Row, style.NoShrink(true), style.Height(controls.FooterHeight),
		style.Padding(0, controls.Section, 0, 0), style.Gap(controls.Section), style.Background(controls.Surface))
	size := footer.Size()
	footer.Children(func() {
		app.preferenceControls()
		app.printingControls()
		ui.Show(func() bool { return !app.history.Get() && app.hasEdits() }, func() {
			ui.Row().Style(style.Gap(controls.Field), style.NoShrink(true)).Children(func() {
				compact := func() bool {
					return size.Get().Width-controls.SidebarWidth < 128*controls.Unit && app.hasNotice()
				}
				controls.GhostAction("cancel", func() string { return "X" }, func() string { return tr("Cancel edits") },
					controls.DangerGhost, compact, app.restoreSettings)
				controls.Action("save", "Check", tr("Save and enable"), controls.Primary, func() { app.send(saveSettings) })
			})
		})
	})
}
