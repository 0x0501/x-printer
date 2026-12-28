//go:build updater_preview

package main

import (
	"context"
	"log"
	"math"
	"os"
	"path/filepath"
	"time"

	"x-printer/internal/controls"
	"x-printer/internal/release"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

// This entry point never starts a station, a service controller or an updater.
func main() {
	if err := runPreview(); err != nil {
		log.Fatal(err)
	}
}

func runPreview() error {
	dir, err := os.MkdirTemp("", "x-printer-preview-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	local, err := openStore(filepath.Join(dir, "preview.sqlite3"))
	if err != nil {
		return err
	}
	defer local.close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	releaseVersion = "1.2.0"
	const title = "X Printer · 更新预览"
	chinese["Hide to tray"] = "退出预览"
	chinese["Service registration is disabled in automated tests."] = "本地预览不会修改 Windows 服务。"
	chinese["Preview only. No download, installation or restart will take place."] = "本次仅模拟更新，不会下载文件、安装程序或重启客户端。"
	chinese["Update preview complete"] = "更新预览完成"
	chinese["Local preview"] = "本地预览"
	chinese["Up to date"] = "已是最新"
	chinese["Simulate failure"] = "模拟失败"
	app := &panel{
		ctx: ctx, preferences: ui.NewSignal(preferences{Language: "zh", Theme: "light"}),
		profile: ui.NewSignal(&config{
			URL: "https://preview.example.test", Device: "WIN-SHI-simulator", Enabled: true,
			Token: "local-preview-only", Printers: []string{simulatorName},
		}),
		station: &station{local: local, state: status{
			Connection: connection{state: connected, printers: 1},
			Printers:   []printer{{Name: simulatorName, Color: true, Duplex: true}},
		}},
	}
	app.updates = newUpdateDialog(app.previewCheck, app.previewDownload)
	mygo.Theme.SetSource("light")
	mygo.App.SetName(title)
	mygo.App.WhenReady(func() {
		app.createWindow(title, func() {
			ui.DynamicOn(func() string { return app.preferences.Get().Language }, func(string) {
				app.layout(app.previewFooter)
			})
		})
		app.window.OnHide(func() { mygo.App.Quit() })
		mygo.App.OnBeforeQuit(func(*mygo.QuitEvent) { cancel() })
		app.window.Focus()
		app.previewCheck()
	})
	return mygo.App.Run()
}

func (app *panel) previewFooter() {
	u := app.updates
	ui.Row().Style(controls.Row, style.NoShrink(true), style.Height(controls.FooterHeight),
		style.Padding(0, controls.Group, 0, 0), style.Gap(controls.Inset), style.Background(controls.Surface)).Children(func() {
		app.preferenceControls()
		ui.Text(app.tr("Local preview")).Style(controls.Small, controls.Fill, style.TextColor(controls.Focus))
		controls.Action("preview-current", "Check", app.tr("Up to date"), controls.Ghost, func() {
			u.manifest = release.Manifest{}
			u.phase.Set(updateCurrent)
			u.open.Set(true)
		})
		controls.Action("preview-error", "CircleAlert", app.tr("Simulate failure"), controls.Ghost, func() {
			u.manifest = release.Manifest{}
			u.hint = "The update could not be verified. Contact your administrator."
			u.phase.Set(updateFailed)
			u.open.Set(true)
		})
	})
}

func (app *panel) previewCheck() {
	u := app.updates
	if u.cancel != nil || u.locked() {
		return
	}
	ctx, cancel := context.WithCancel(app.ctx)
	u.cancel = cancel
	u.manifest = release.Manifest{}
	u.hint = "Preview only. No download, installation or restart will take place."
	u.phase.Set(checkingUpdate)
	u.open.Set(true)
	time.AfterFunc(1600*time.Millisecond, func() {
		mygo.RunOnMain(func() {
			if ctx.Err() == nil {
				cancel()
				u.cancel = nil
				u.manifest = release.Manifest{Version: "1.2.1", Size: 16 << 20, InstallerSize: 28 << 20}
				u.phase.Set(updateOffered)
			}
		})
	})
}

func (app *panel) previewDownload() {
	u := app.updates
	if u.phase.Peek() != updateOffered {
		return
	}
	ctx, cancel := context.WithCancel(app.ctx)
	u.cancel = cancel
	u.stats.Set(downloadStats{})
	u.phase.Set(downloadingUpdate)
	size := u.manifest.Size
	go func() {
		defer cancel()
		tick := time.NewTicker(100 * time.Millisecond)
		defer tick.Stop()
		var n int64
		for step := 0; n < size; step++ {
			select {
			case <-ctx.Done():
			case <-tick.C:
			}
			if ctx.Err() != nil {
				break
			}
			rate := int64((1.1 + .45*math.Sin(float64(step)/9)) * (1 << 20))
			n = min(size, n+rate/10)
			mygo.RunOnMain(func() { u.stats.Set(downloadStats{n, rate}) })
		}
		for _, phase := range []string{verifyingUpdate, waitingUpdate, installingUpdate} {
			if ctx.Err() != nil {
				break
			}
			mygo.RunOnMain(func() { u.phase.Set(phase) })
			select {
			case <-ctx.Done():
			case <-time.After(1500 * time.Millisecond):
			}
		}
		mygo.RunOnMain(func() {
			u.cancel = nil
			if ctx.Err() != nil {
				u.phase.Set(updateOffered)
				u.open.Set(false)
				return
			}
			u.phase.Set("Update preview complete")
		})
	}()
}
