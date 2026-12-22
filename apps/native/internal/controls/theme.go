package controls

import (
	"time"

	"x-printer/assets"

	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

const (
	Unit         = 4
	Field        = 2 * Unit
	Inset        = 3 * Unit
	Group        = 4 * Unit
	Section      = 6 * Unit
	ButtonHeight = 8 * Unit
	ButtonInset  = 10
	ButtonGap    = 6
	Height       = 9 * Unit
	CaptionSize  = 10 * Unit
	FooterHeight = 11 * Unit
	BrandSize    = 5 * Unit
	SidebarWidth = 49 * Unit
	Radius       = 6
)

func pair(light, dark string) style.Color {
	return style.LightDark(style.Hex(light), style.Hex(dark))
}

type ActionStyle struct {
	skin  style.Attr
	color style.Color
}

var (
	Ink      = pair("#171717", "#ededed")
	Muted    = pair("#666666", "#a1a1a1")
	Paper    = pair("#ffffff", "#111111")
	Surface  = pair("#fafafa", "#0a0a0a")
	Hover    = pair("#f2f2f2", "#1f1f1f")
	Selected = pair("#ebebeb", "#292929")
	Border   = pair("#eaeaea", "#2b2b2b")
	Stroke   = pair("#d6d6d6", "#444444")
	Subtle   = pair("#a3a3a3", "#808080")
	Focus    = pair("#0070f3", "#52a8ff")
	Success  = pair("#00a66a", "#47d7a1")
	Error    = pair("#c50000", "#ff8080")

	Row      = style.Of(style.Width(style.Fill), style.Align(style.Center), style.Gap(Field))
	Fill     = style.Of(style.Grow(1), style.Basis(0), style.MinWidth(0))
	Label    = style.Of(style.FontSize(13), style.FontWeight(style.Medium), style.TextColor(Ink))
	Small    = style.Of(style.FontSize(13), style.TextColor(Muted))
	Heading  = style.Of(style.FontSize(16), style.FontWeight(style.Semibold), style.TextColor(Ink))
	Title    = style.Of(Heading, style.FontSize(20), style.LetterSpacing(-.4))
	quick    = ui.Animation{Duration: 100 * time.Millisecond, Ease: ui.CubicBezier(.25, .1, .25, 1)}
	Feedback = ui.Animate(&ui.Transition{Animation: quick, Colors: true})
	MarkFade = ui.Animate(&ui.Transition{Animation: quick, Opacity: true})

	Input = style.Of(style.Width(style.Fill), style.Height(Height), style.Radius(Radius), style.Background(Paper),
		style.TextColor(Ink), style.FontSize(14), style.BorderWidth(1), style.BorderColor(Stroke),
		style.Hover(style.BorderColor(Subtle)), style.Focused(style.BorderColor(Focus)))
	focusRing   = style.FocusVisible(ui.Animate(nil), style.BorderWidth(1), style.BorderColor(Focus))
	interactive = style.Of(style.Cursor(style.CursorPointer), style.Radius(Radius), style.Hover(style.Background(Hover)),
		style.Pressed(style.Opacity(.8)))
	Target      = style.Of(interactive, focusRing)
	CheckboxRow = style.Of(interactive, Feedback, style.Align(style.Center), style.Gap(Inset),
		style.Margin(0, -Inset), style.Padding(Field, Inset), style.FocusVisible(style.Background(Selected)))
	CheckboxLabel = style.Of(Label, style.FontSize(14), style.SingleLine(true))

	Button  = style.Of(Target, style.Height(ButtonHeight), style.NoShrink(true), style.Padding(0, ButtonInset), style.Gap(ButtonGap))
	Sidebar = style.Of(style.Width(SidebarWidth), style.Height(style.Fill), style.NoShrink(true),
		style.BorderWidth(0, 1, 0, 0), style.BorderColor(Border))
	Outline     = ActionStyle{style.Of(style.Background(Paper), style.BorderWidth(1), style.BorderColor(Stroke)), Ink}
	Primary     = ActionStyle{style.Of(style.Background(Ink), style.Hover(style.Background(pair("#383838", "#cccccc")))), Paper}
	Ghost       = ActionStyle{style.Hover(style.Background(Hover)), Ink}
	DangerGhost = ActionStyle{style.Hover(style.Background(pair("#ffebeb", "#3c1618"))), Error}
	icons       = loadIcons()
)

func loadIcons() map[string]*ui.SVG {
	loaded := map[string]*ui.SVG{}
	for name, svg := range assets.Icons() {
		icon, err := ui.ParseSVG([]byte(svg))
		if err != nil {
			panic(err)
		}
		loaded[name] = icon
	}
	return loaded
}

type Choice struct {
	Value, Label string
}

func IconButton(key string, symbol, label func() string) ui.Element {
	return ui.ButtonBase().Group().Key(key).Label(label).Tooltip(label).Style(Target, Feedback,
		style.Width(ButtonHeight), style.Height(ButtonHeight), style.NoShrink(true), style.Align(style.Center), style.Justify(style.Center)).Children(func() {
		ui.Icon(func() *ui.SVG { return icons[symbol()] }).Style(Feedback, style.Width(Group), style.Height(Group),
			style.TextColor(Muted), style.GroupHover(style.TextColor(Ink)))
	})
}

func PreferenceMenu(key, symbol, label, current string, choices []Choice, change func(string)) {
	button := IconButton(key, func() string { return symbol }, func() string { return label })
	menu := button.MenuBase(ui.NewSignal(false))
	menu.Popup(func(panel ui.Element) {
		panel.Style(style.Width(144), style.Padding(Unit), style.Radius(Inset), style.Background(Paper),
			style.BorderWidth(1), style.BorderColor(Border), style.Shadow(style.BoxShadow{Y: 2, Blur: 8, Color: style.RGBA(0, 0, 0, .12)}))
		selected := ui.NewSignal(current)
		for _, choice := range choices {
			menu.RadioItem(selected, choice.Value).Key(key+"-"+choice.Value).Label(choice.Label).
				OnClick(func() { change(choice.Value) }).
				Style(Row, Target, style.Height(ButtonHeight), style.Padding(0, Field), style.Focused(style.Background(Hover))).
				Children(func() {
					ui.Text(choice.Label).Style(Fill, style.FontSize(13), style.TextColor(Ink))
					if current == choice.Value {
						Icon("Check", Group, Ink)
					}
				})
		}
	}, ui.Placement{Side: ui.SideTop, Align: style.Start, Offset: Unit})
}

func Icon[Color style.ColorValue](name string, size int, color Color) {
	ui.Icon(icons[name]).Style(style.Width(size), style.Height(size), style.TextColor(color), style.NoShrink(true))
}

func CaptionButton(key string, symbol, label func() string, click func()) {
	hover, tint := Selected, Ink
	if key == "hide" {
		hover, tint = style.Hex("#c42b1c"), style.Hex("#ffffff")
	}
	button := ui.ButtonBase().Group().Key(key).Label(label).Tooltip(label).OnClick(click)
	if key == "maximize" {
		button = button.MaximizeButton()
	}
	button.Style(Feedback, style.Width(CaptionSize), style.Height(CaptionSize), style.NoShrink(true),
		style.Hover(style.Background(hover)), style.Pressed(style.Opacity(.8)), focusRing).Children(func() {
		ui.Icon(func() *ui.SVG { return icons[symbol()] }).
			Style(Feedback, style.Width(14), style.Height(14), style.TextColor(Muted), style.GroupHover(style.TextColor(tint)))
	})
}

func Divider() {
	ui.Box().Style(style.Background(Border), style.Width(style.Fill), style.Height(1), style.NoShrink(true))
}

func Action(key, name, label string, variant ActionStyle, click func()) {
	ui.ButtonBase().Key(key).Label(label).OnClick(click).Style(Button, variant.skin, Feedback).Children(func() {
		Icon(name, 14, variant.color)
		ui.Text(label).Style(Label, style.TextColor(variant.color), style.SingleLine(true))
	})
}

func GhostAction(key string, name, label func() string, variant ActionStyle, compact func() bool, click func()) ui.Element {
	return ui.ButtonBase().Key(key).Label(label).OnClick(click).Tooltip(func() string {
		if compact() {
			return label()
		}
		return ""
	}).Style(Button, variant.skin, Feedback, style.Dynamic(func() style.Attr {
		if compact() {
			return style.Padding(0, Field, 0, ButtonInset)
		}
		return style.Padding(0, ButtonInset)
	})).Children(func() {
		ui.Icon(func() *ui.SVG { return icons[name()] }).
			Style(style.Width(14), style.Height(14), style.TextColor(variant.color), style.NoShrink(true))
		ui.Show(func() bool { return !compact() }, func() {
			ui.Text(label).Style(Label, style.TextColor(variant.color), style.SingleLine(true))
		})
	})
}

func NavigationItem(key string, name, label func() string, active func() bool, click func()) {
	color := func() style.Color {
		if active() {
			return Ink
		}
		return Muted
	}
	ui.ButtonBase().Key(key).Label(label).OnClick(click).Style(Button, style.Width(style.Fill),
		style.Justify(style.Start), style.Background(func() style.Color {
			if active() {
				return Selected
			}
			return Surface
		})).Children(func() {
		ui.Icon(func() *ui.SVG { return icons[name()] }).
			Style(style.Width(Group), style.Height(Group), style.TextColor(color))
		ui.Text(label).Style(Label, style.TextColor(color), style.SingleLine(true))
	})
}
