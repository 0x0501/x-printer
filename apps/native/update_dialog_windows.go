package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"time"

	"x-printer/internal/controls"
	"x-printer/internal/release"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
	"golang.org/x/sys/windows"
)

const (
	checkingUpdate    = "Checking for updates…"
	updateOff         = "Updates are unavailable in this build."
	updateCurrent     = "X Printer is up to date"
	updateOffered     = "Update available"
	downloadingUpdate = "Downloading update…"
	verifyingUpdate   = "Verifying update…"
	waitingUpdate     = "Waiting for printing to finish…"
	installingUpdate  = "Installing update…"
	updateFailed      = "Update failed"
)

type updateDialog struct {
	check, start func()
	open         *ui.Signal[bool]
	phase        *ui.Signal[string]
	stats        *ui.Signal[downloadStats]
	manifest     release.Manifest
	hint         string
	cancel       context.CancelFunc
	done         chan struct{}
	guard        *os.File
}

func newUpdateDialog(check, start func()) *updateDialog {
	return &updateDialog{
		check: check, start: start,
		open: ui.NewSignal(false), phase: ui.NewSignal(""), stats: ui.NewSignal(downloadStats{}),
	}
}

type downloadStats struct{ bytes, rate int64 }

func (u *updateDialog) locked() bool {
	switch u.phase.Peek() {
	case downloadingUpdate, verifyingUpdate, waitingUpdate, installingUpdate:
		return true
	}
	return false
}

func (u *updateDialog) fail(err error) {
	log.Printf("Windows update: %v", err)
	switch {
	case errors.Is(err, windows.ERROR_CANCELLED):
		u.hint = "Administrator approval was canceled. Select again to retry."
	case errors.Is(err, windows.ERROR_LOCK_VIOLATION):
		u.hint = "The station is processing a job. Try again when printing finishes."
	case errors.Is(err, release.ErrInvalid):
		u.hint = "The update could not be verified. Contact your administrator."
	case errors.Is(err, release.ErrNotFound) && u.phase.Peek() == downloadingUpdate:
		u.hint = "This update is no longer available. Select Retry to check for the latest version."
	case u.phase.Peek() == checkingUpdate:
		u.hint = connectionHint(err)
	default:
		u.hint = "Check your connection, available disk space and administrator permissions."
	}
	u.phase.Set(updateFailed)
}

func (app *panel) checkUpdate() {
	u := app.updates
	if u.cancel != nil || u.locked() {
		return
	}
	u.manifest = release.Manifest{}
	u.hint = ""
	u.phase.Set(checkingUpdate)
	u.open.Set(true)
	ctx, cancel := context.WithCancel(app.ctx)
	u.cancel = cancel
	go func() {
		defer cancel()
		m, err := currentFeed().check(ctx)
		mygo.RunOnMain(func() {
			if ctx.Err() != nil || app.quitting {
				return
			}
			u.cancel = nil
			switch {
			case errors.Is(err, mygo.ErrUpdatesDisabled):
				u.phase.Set(updateOff)
			case err != nil:
				u.fail(err)
			case m.Version == "":
				u.phase.Set(updateCurrent)
			default:
				u.manifest = m
				u.phase.Set(updateOffered)
			}
		})
	}()
}

func (app *panel) startUpdate() {
	u := app.updates
	if u.phase.Peek() != updateOffered || app.control == nil || app.changing.Peek() {
		return
	}
	if app.hasEdits() {
		u.hint = "Save or cancel your edits before updating."
		u.phase.Set(updateFailed)
		return
	}
	u.stats.Set(downloadStats{})
	u.phase.Set(downloadingUpdate)
	ctx, cancel := context.WithCancel(app.ctx)
	u.cancel = cancel
	done := make(chan struct{})
	u.done = done
	m := u.manifest
	go func() {
		defer close(done)
		defer cancel()
		err := app.applyUpdate(ctx, m)
		mygo.RunOnMain(func() {
			u.cancel = nil
			if app.quitting {
				return
			}
			switch {
			case err == nil:
				relaunchProgram = app.control.program
				mygo.App.Quit()
			case ctx.Err() != nil:
				u.phase.Set(updateOffered)
				u.open.Set(false)
			default:
				u.fail(err)
			}
		})
	}()
}

func (app *panel) applyUpdate(ctx context.Context, m release.Manifest) error {
	u := app.updates
	work, err := os.MkdirTemp("", "x-printer-update-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(work)
	last, previous := time.Now(), int64(0)
	var rate int64
	path, err := downloadUpdate(ctx, work, m, func(n int64) {
		if elapsed := time.Since(last); elapsed >= 300*time.Millisecond || n == m.Size && n != previous {
			rate = int64(float64(n-previous) / elapsed.Seconds())
			last, previous = time.Now(), n
		}
		mygo.RunOnMain(func() {
			u.stats.Set(downloadStats{n, rate})
			if n == m.Size {
				u.phase.Set(verifyingUpdate)
			}
		})
	})
	if err != nil {
		return err
	}
	file, err := verifiedInstaller(path, m)
	if err != nil {
		return err
	}
	defer file.Close()
	guard, err := app.station.local.waitForIdle(ctx, func() {
		mygo.RunOnMain(func() { u.phase.Set(waitingUpdate) })
	})
	if err != nil {
		return err
	}
	mygo.RunOnMain(func() {
		if ctx.Err() == nil {
			u.phase.Set(installingUpdate)
		}
	})
	if ctx.Err() != nil {
		guard.Close()
		return ctx.Err()
	}
	if err := app.control.installUpdate(path, m.Version); err != nil {
		guard.Close()
		return err
	}
	// Keep new claims blocked until the old client has exited its worker loop.
	u.guard = guard
	return nil
}

func (local *store) waitForIdle(ctx context.Context, waiting func()) (*os.File, error) {
	guard, err := local.lockJobs(true)
	if !errors.Is(err, windows.ERROR_LOCK_VIOLATION) {
		return guard, err
	}
	waiting()
	deadline := time.NewTimer(90 * time.Second)
	defer deadline.Stop()
	retry := time.NewTicker(250 * time.Millisecond)
	defer retry.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-deadline.C:
			return nil, windows.ERROR_LOCK_VIOLATION
		case <-retry.C:
			guard, err = local.lockJobs(true)
			if !errors.Is(err, windows.ERROR_LOCK_VIOLATION) {
				return guard, err
			}
		}
	}
}

func byteCount(n int64) string {
	if n < 1024 {
		return fmt.Sprintf("%d B", n)
	}
	if n < 1<<20 {
		return fmt.Sprintf("%.1f KB", float64(n)/1024)
	}
	return fmt.Sprintf("%.1f MB", float64(n)/(1<<20))
}

func versionLabel() string {
	if releaseVersion == "" {
		return "v0.0.0-dev"
	}
	return "v" + releaseVersion
}

func (app *panel) versionControl() {
	if app.updates == nil {
		app.updates = newUpdateDialog(app.checkUpdate, app.startUpdate)
	}
	u := app.updates
	tr := app.tr
	label := tr("Check for updates")
	ui.ButtonBase().Key("version").Label(versionLabel()+" · "+label).Tooltip(label).OnClick(u.check).
		Disabled(func() bool { return app.changing != nil && app.changing.Get() }).
		Style(controls.Fill, controls.Target, controls.Feedback, style.Height(controls.ButtonHeight), style.Justify(style.Center), style.Align(style.Center)).Children(func() {
		ui.Text(versionLabel()).Key("version-label").Style(controls.Small, style.FontSize(12), style.SingleLine(true))
	})
	ui.Watch(u.open.Get, func(open, wasOpen bool) {
		if open || !wasOpen {
			return
		}
		if u.locked() {
			u.open.Set(true)
			return
		}
		if u.cancel != nil {
			u.cancel()
			u.cancel = nil
		}
	})
	ui.DialogBase(u.open, func(back, panel ui.Element) {
		back.Style(style.Background(style.RGBA(0, 0, 0, .28)))
		panel.Key("update-dialog").Label(label).Style(style.Width(392), style.Padding(controls.Section), style.Gap(controls.Group),
			style.Radius(controls.Inset), style.Background(controls.Paper), style.Font("Geist"), style.BorderWidth(1), style.BorderColor(controls.Border),
			style.Shadow(style.BoxShadow{Y: 4, Blur: 20, Color: style.RGBA(0, 0, 0, .14)}))
		ui.DynamicOn(u.phase.Get, app.updateContent)
	})
}

func (app *panel) updateContent(phase string) {
	u, tr := app.updates, app.tr
	m := u.manifest
	ui.Row().Style(controls.Row).Children(func() {
		switch phase {
		case checkingUpdate, verifyingUpdate, waitingUpdate, installingUpdate:
			ui.Spinner().Label(tr(phase))
		case updateFailed:
			controls.Icon("CircleAlert", 18, controls.Error)
		case updateCurrent:
			controls.Icon("Check", 18, controls.Success)
		}
		ui.Text(tr(phase)).Key("update-title").Style(controls.Heading, controls.Fill)
	})
	version := appName + " " + versionLabel()
	if m.Version != "" {
		version += "  →  v" + m.Version
	}
	ui.Text(version).Style(controls.Label)
	if phase == updateOffered || u.locked() {
		ui.Text(fmt.Sprintf(tr("Update %s · Installer %s"), byteCount(m.Size), byteCount(m.InstallerSize))).Style(controls.Small)
	}
	if phase == updateOffered {
		hint := u.hint
		if hint == "" {
			hint = "X Printer will restart. Your settings and job history will be kept."
		}
		ui.Text(tr(hint)).Style(controls.Small, style.Width(style.Fill))
	}
	if phase == updateFailed {
		ui.Text(tr(u.hint)).Style(controls.Small, style.Width(style.Fill))
	}
	if u.locked() {
		ui.ProgressBar(func() float64 { return float64(u.stats.Get().bytes) / float64(m.Size) }).
			Label(tr("Download progress")).Style(style.Width(style.Fill), style.TextColor(controls.Focus), style.Background(controls.Border))
		ui.Row().Style(controls.Row).Children(func() {
			ui.Text(func() string {
				s := u.stats.Get()
				return fmt.Sprintf("%d%%   %s / %s", 100*s.bytes/m.Size, byteCount(s.bytes), byteCount(m.Size))
			}).Style(controls.Label, controls.Fill)
			if phase == downloadingUpdate {
				ui.Text(func() string { return byteCount(u.stats.Get().rate) + "/s" }).Style(controls.Small)
			}
		})
	}
	if phase == installingUpdate {
		return
	}
	ui.Row().Style(controls.Row, style.Justify(style.End)).Children(func() {
		dismiss := func() { u.open.Set(false) }
		if u.locked() {
			controls.Action("update-cancel", "X", tr("Cancel"), controls.Ghost, func() {
				if u.cancel != nil {
					u.cancel()
				}
			})
			return
		}
		controls.Action("update-close", "X", tr("Dismiss"), controls.Ghost, dismiss)
		if phase == updateOffered {
			controls.Action("update-install", "Check", tr("Update and restart"), controls.Primary, u.start)
		} else if phase == updateFailed {
			controls.Action("update-retry", "Check", tr("Retry"), controls.Primary, u.check)
		}
	})
}
