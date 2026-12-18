package main

import (
	"strconv"

	"x-printer/internal/controls"

	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

func (app *panel) view() {
	ui.Column().Style(style.Width(style.Fill), style.Height(style.Fill), style.Font("Geist"), style.Background(controls.Paper),
		style.BorderWidth(1), style.BorderColor(controls.Border)).Children(func() {
		app.titleBar()
		controls.Divider()
		ui.Row().Style(style.Width(style.Fill), style.Grow(1), style.Basis(0), style.MinHeight(0)).Children(func() {
			app.navigation()
			ui.Column().Style(controls.Fill, style.Height(style.Fill)).Children(func() {
				ui.Show(app.history.Get, app.jobs, app.settings)
			})
		})
		controls.Divider()
		app.footer()
	})
}

func (link connection) heading(enabled bool) notice {
	switch link.state {
	case connecting:
		return notice{key: "Connecting…"}
	case disconnected:
		return notice{key: "Connection failed", detail: link.detail}
	case unauthorized:
		return notice{key: errUnauthorized.Error()}
	case connected:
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
	case link.state == unauthorized:
		return "Printing unavailable"
	case link.state == disconnected:
		return "Reconnecting…"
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
			ui.Row().Key("brand").Role(ui.RoleGroup).Label("X Printer").Style(controls.Sidebar, style.Align(style.Center),
				style.Padding(0, controls.Group), style.Gap(controls.Inset)).Children(func() {
				ui.Image(app.logo).Label("X Printer").Key("logo").Style(style.Width(controls.BrandSize), style.Height(controls.BrandSize), style.NoShrink(true))
				ui.Text("X Printer").Key("brand-name").Style(controls.Heading, style.FontSize(17), style.LetterSpacing(-.6), style.NoShrink(true))
			})
			ui.Box().Style(controls.Feedback, style.Margin(0, controls.Field, 0, controls.Section), style.Width(8), style.Height(8), style.Radius(4), style.NoShrink(true), style.Background(func() style.Color {
				if app.state.Get().Connection.state == connected {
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
	ui.Column().Key("sidebar").Role(ui.RoleNavigation).Label("X Printer").Style(controls.Sidebar, style.Gap(controls.Unit),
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
				ui.Row().Style(controls.Row).Children(func() { app.textField("url", tr("Server URL"), app.url) })
				ui.Row().Style(controls.Row, style.Gap(controls.Group)).Children(func() {
					app.textField("device", tr("Device name"), app.device)
					app.tokenField()
				})
			})
			controls.Divider()
			ui.Column().Style(style.Width(style.Fill), style.Gap(controls.Field)).Children(func() {
				ui.Text(tr("Local printers")).Style(controls.Heading)
				ui.Dynamic(app.printers)
			})
			if app.simulated {
				ui.Text(tr("Simulation only · Jobs are saved as PDFs")).Style(controls.Small)
				return
			}
			controls.Divider()
			ui.Row().Style(controls.Row, style.Gap(controls.Group)).Children(func() {
				ui.Column().Style(controls.Fill, style.Gap(controls.Unit)).Children(func() {
					ui.Text(tr("Background printing")).Style(controls.Heading)
					if app.background {
						ui.Text(tr("Starts at sign-in · Stays awake on AC when enabled")).Style(controls.Small)
					} else {
						ui.Text(tr("Restart and launch at sign-in")).Style(controls.Small)
					}
				})
				if !app.background {
					controls.Action("install", "Download", tr("Install for this user"), controls.Outline, func() { app.send(installStation) })
				}
			})
		})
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
		ui.CheckboxBase(selected).OnChange(app.clearFormError).Key("printer-"+strconv.Itoa(index)).Label(item.Name).
			Style(controls.Row, controls.Target, style.Padding(controls.Inset), style.Gap(controls.Inset),
				style.BorderWidth(1), style.BorderColor(controls.Border),
				style.Checked(style.BorderColor(controls.Stroke))).Children(func() {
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
			ui.Text(item.Name).Tooltip(item.Name).Style(controls.Fill, controls.Label, style.FontSize(14), style.SingleLine(true))
			ui.Text(tr(mode)+" · "+tr(side)).Style(controls.Small, style.NoShrink(true))
		})
	}
}

func (app *panel) jobs() {
	ui.ScrollView().Style(style.Width(style.Fill), style.Grow(1)).Children(func() {
		ui.Column().Style(style.Width(style.Fill), style.Padding(controls.Section), style.Gap(controls.Section)).Children(func() {
			ui.Text(app.tr("Job history")).Style(controls.Title)
			ui.Column().Style(style.Width(style.Fill), style.BorderColor(controls.Border), style.BorderWidth(1), style.Radius(controls.Radius)).Children(func() {
				ui.Dynamic(app.historyRows)
			})
		})
	})
}

func (app *panel) historyRows() {
	tr := app.tr
	history := app.records.Get()
	if len(history) == 0 {
		ui.Column().Style(style.Width(style.Fill), style.Align(style.Center), style.Padding(80, controls.Section), style.Gap(controls.Inset)).Children(func() {
			controls.Icon("History", 24, controls.Muted)
			ui.Text(tr("No jobs yet")).Key("empty").Style(controls.Small)
		})
		return
	}
	ui.Row().Style(controls.Row, style.Padding(controls.Field, controls.Group), style.Background(controls.Surface)).Children(func() {
		ui.Text(tr("Job number")).Style(controls.Small, style.Width(148))
		ui.Text(tr("Printer")).Style(controls.Small, controls.Fill)
		ui.Text(tr("Status")).Style(controls.Small, style.Width(112))
	})
	for _, item := range history {
		controls.Divider()
		ui.Row().Style(controls.Row, style.Padding(controls.Group)).Children(func() {
			ui.Text(item.ID).Style(controls.Label, style.Font("monospace"), style.Width(148))
			ui.Text(item.Printer).Tooltip(item.Printer).Style(controls.Small, controls.Fill, style.SingleLine(true))
			color := controls.Muted
			if item.Status == "Completed" && item.Detail == "" {
				color = controls.Success
			}
			label := tr(item.Status)
			if item.Detail != "" {
				label += " · " + tr(item.Detail)
			}
			ui.Row().Style(style.Align(style.Center), style.Gap(controls.Field), style.Width(112)).Children(func() {
				ui.Box().Style(style.Width(8), style.Height(8), style.Radius(4), style.Background(color), style.NoShrink(true))
				ui.Text(label).Style(controls.Label, controls.Fill)
			})
		})
	}
}

func (app *panel) warning() string {
	if message := app.formError.Get(); message != "" && !app.history.Get() {
		return message
	}
	return app.state.Get().Warning
}

func (app *panel) footerMessage() string {
	if message := app.warning(); message != "" {
		return app.tr(message)
	}
	info := app.state.Get()
	if info.Activity.key != "" {
		return info.Activity.format(app.tr(info.Activity.key))
	}
	return app.tr(info.Connection.idleMessage(app.profile.Get().Enabled))
}

func (app *panel) printingControls() {
	const labelWidth, noticeWidth = 40 * controls.Unit, 24 * controls.Unit
	row := ui.Row().Style(controls.Fill, style.Align(style.Center), style.Gap(controls.Inset))
	size := row.Size()
	row.Children(func() {
		ui.Show(app.canTogglePrinting, func() {
			compact := func() bool {
				width := size.Get().Width
				return width < labelWidth || (width < labelWidth+noticeWidth && app.footerMessage() != "")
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
		ui.Text(app.footerMessage).Key("notice").Tooltip(app.footerMessage).
			Style(controls.Small, controls.Fill, style.MaxLines(2), style.TextColor(func() style.Color {
				if app.warning() != "" {
					return controls.Error
				}
				return controls.Muted
			}))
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
		ui.Show(app.history.Get, func() {
			controls.Action("tray", "PanelBottomClose", tr("Hide to tray"), controls.Outline, app.window.Hide)
		}, func() {
			ui.Show(app.hasEdits, func() {
				ui.Row().Style(style.Gap(controls.Field), style.NoShrink(true)).Children(func() {
					compact := func() bool {
						return size.Get().Width-controls.SidebarWidth < 128*controls.Unit && app.footerMessage() != ""
					}
					controls.GhostAction("cancel", func() string { return "X" }, func() string { return tr("Cancel edits") },
						controls.DangerGhost, compact, app.restoreSettings)
					controls.Action("save", "Check", tr("Save and enable"), controls.Primary, func() { app.send(saveSettings) })
				})
			})
		})
	})
}
