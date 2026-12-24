import assert from "node:assert/strict"
import { resolve } from "node:path"
import zh from "@/native/assets/zh.json"

export const folder = resolve(
  "../../.local/e2e",
  process.argv.includes("--edge") ? "edge" : process.argv.includes("--native") ? "windows" : "."
)
const automation = resolve(folder, "mygo-automation.exe")
const macSimulator =
  process.platform === "darwin" && process.argv.some(arg => ["--external", "--edge", "--access"].includes(arg))
export const nativeExecutable = macSimulator
  ? resolve(`../native/dist/darwin-${process.arch}/X Printer Simulator.app/Contents/MacOS/X Printer Simulator`)
  : resolve(folder, "x-printer-test.exe")
const ghostIconInset = 12

export async function buildDesktop() {
  if (macSimulator) {
    assert(await Bun.file(nativeExecutable).exists(), `Missing simulator at ${nativeExecutable}`)
    return
  }
  assert.equal(process.platform, "win32")
  if (process.argv.includes("--native")) {
    const resources = Bun.spawn(["go", "run", "-mod=readonly", "./cmd/build", "-resources"], {
      cwd: resolve("../native"),
      stdout: "inherit",
      stderr: "inherit"
    })
    assert.equal(await resources.exited, 0)
  }
  for (const [binary, source] of [
    [automation, "github.com/egoist/mygo/plugins/automation/cmd/mygo-automation"],
    [nativeExecutable, "."]
  ]) {
    const build = Bun.spawn(["go", "build", "-mod=readonly", "-tags", "virtual,simulator", "-o", binary, source], {
      env: { ...process.env, CGO_ENABLED: "0" },
      cwd: resolve("../native"),
      stdout: "inherit",
      stderr: "inherit"
    })
    assert.equal(await build.exited, 0)
  }
}

type Node = {
  key?: string
  role: string
  label?: string
  value?: string
  states?: string[]
  bounds: { x: number; y: number; width: number; height: number }
}

export function desktop(session: string) {
  const socket = resolve(folder, `${session}.sock`)
  function run(...args: string[]) {
    const child = Bun.spawnSync([automation, ...args], {
      env: { ...process.env, MYGO_AUTOMATION_SESSION: session },
      stderr: "pipe",
      timeout: 10000
    })
    if (child.exitCode !== 0) throw new Error(`MyGo ${args[0]} failed: ${child.stderr.toString()}`)
    return child.stdout.toString()
  }
  const tree = (): Node[] => JSON.parse(run("snapshot", "--json")).nodes
  function control(key: string, nodes = tree()) {
    const result = nodes.find(node => node.key === key)
    assert(result, `Missing native control ${key}`)
    return result
  }
  const press = (key: string) => run("press", `key=${key}`, "--settle")
  async function shot(name: string, hover = "logo") {
    for (const key of ["settings", "history", hover]) {
      run("pointer", "move", `key=${key}`, "--settle")
      await Bun.sleep(200)
    }
    run("screenshot", resolve(folder, `native-${name}.png`))
    run("pointer", "move", "key=logo", "--settle")
  }
  function checkPrintingAction(label: string) {
    const nodes = tree()
    const toggle = control("toggle", nodes)
    assert.equal(nodes.filter(node => node.key === "toggle").length, 1)
    assert.equal(toggle.label, label)
    assert(!nodes.find(node => node.key === "notice")?.label, "Idle printing state is shown twice")
    const sidebar = control("sidebar", nodes).bounds
    const iconStart = toggle.bounds.x + ghostIconInset
    assert.equal(iconStart, sidebar.x + sidebar.width + 24)
    assert.equal(toggle.bounds.y, control("theme", nodes).bounds.y)
    assert.equal(toggle.bounds.height, 32)
    const action = nodes.find(node => node.key === "cancel")
    if (action) assert(toggle.bounds.x + toggle.bounds.width < action.bounds.x)
  }
  function checkEdits(editing: boolean, language: "zh" | "en" = "zh") {
    const nodes = tree()
    if (!editing) {
      assert(!nodes.some(node => node.key === "save" || node.key === "cancel"), "Unexpected edit actions")
      return
    }
    const save = control("save", nodes)
    const cancel = control("cancel", nodes)
    assert.equal(save.label, language === "en" ? "Save and enable" : zh["Save and enable"])
    assert.equal(cancel.label, language === "en" ? "Cancel edits" : zh["Cancel edits"])
    assert(
      Math.abs(save.bounds.x - cancel.bounds.x - cancel.bounds.width - 8) < 0.01,
      "Expected Cancel edits 8px to the left of Save and enable"
    )
    assert.equal(cancel.bounds.y, save.bounds.y)
    assert.equal(save.bounds.y, control("theme", nodes).bounds.y)
    const toggle = nodes.find(node => node.key === "toggle")?.bounds
    const notice = nodes.find(node => node.key === "notice")?.bounds
    if (toggle) {
      const sidebar = control("sidebar", nodes).bounds
      const close = control("hide", nodes).bounds
      const left = toggle.x + ghostIconInset - (sidebar.x + sidebar.width)
      const right = close.x + close.width - (save.bounds.x + save.bounds.width)
      assert(Math.abs(left - right) < 0.01, `Uneven footer insets: ${left} and ${right}`)
      assert(toggle.x + toggle.width <= (notice?.x ?? cancel.bounds.x))
    }
    if (notice) assert(notice.x + notice.width <= cancel.bounds.x)
  }
  function checkActions(locale: "zh" | "en" = "zh") {
    const nodes = tree()
    const actions = nodes.filter(node => node.role === "button")
    const boundsFor = (key: string) => control(key, nodes).bounds
    const caption = ["minimize", "maximize", "hide"]
    assert(actions.length >= 6)
    for (const { key, label, bounds } of actions) {
      assert(label, `Missing action label on ${key}`)
      if (key && caption.includes(key)) {
        assert.equal(bounds.width, 40, `Unexpected width on ${key}`)
        assert.equal(bounds.height, bounds.width, `Expected a square control on ${key}`)
      } else {
        assert.equal(bounds.height, 32, `Unexpected height on ${key}`)
        if (key === "language" || key === "theme" || key === "token-visibility")
          assert.equal(bounds.width, bounds.height)
        else assert(bounds.width > bounds.height, `Missing room for the text on ${key}`)
      }
    }
    const boxes = caption.map(boundsFor)
    for (const [index, box] of boxes.entries()) {
      assert.equal(box.y, 0, `${caption[index]} must touch the top of the window`)
      assert.equal(box.x, boxes[0].x + index * box.width)
    }
    const close = boundsFor("hide")
    const { contentBounds } = JSON.parse(run("windows", "--json")).windows[0]
    assert.equal(Math.round(close.x + close.width), contentBounds.width, "Close button must touch the right edge")
    const brand = boundsFor("brand")
    const logo = boundsFor("logo")
    const sidebar = boundsFor("sidebar")
    assert.equal(brand.height, 40)
    assert.equal(logo.width, 20)
    assert.equal(logo.height, logo.width)
    assert.equal(logo.y + logo.height / 2, brand.y + brand.height / 2)
    assert.equal(logo.x - brand.x, 16)
    for (const key of ["settings", "history"]) {
      assert.equal(boundsFor("brand-name").x, boundsFor(key).x + 32, `Misaligned sidebar label on ${key}`)
    }
    assert.equal(brand.x + brand.width, sidebar.x + sidebar.width)
    const language = boundsFor("language")
    const theme = boundsFor("theme")
    assert.equal(language.x, boundsFor("settings").x)
    assert.equal(language.y - (sidebar.y + sidebar.height + 1), 6)
    assert.equal(theme.y, language.y)
    assert.equal(theme.x, language.x + language.width + 4)
    assert(theme.x + theme.width < sidebar.x + sidebar.width)
    checkPrintingAction(locale === "en" ? "Pause printing" : zh["Pause printing"])
    assert(!actions.some(node => node.key === "tray"), "Unexpected tray action in the footer")
  }
  async function waitFor(check: () => boolean, message: string) {
    for (let count = 0; count < 90; count++) {
      if (check()) return
      await Bun.sleep(150)
    }
    assert.fail(message)
  }
  async function showWindow(input: Bun.FileSink) {
    input.write("show\n")
    await input.flush()
    await waitFor(
      () => !run("windows").includes("hidden") && control("theme").bounds.height > 0,
      "Tray window did not reopen"
    )
  }
  function openLanguage(expected: "zh" | "en") {
    run("click", "key=language", "--settle")
    const nodes = tree()
    const choices = nodes.filter(node => node.role === "menuItemRadio")
    assert.deepEqual(
      choices.map(node => node.label),
      [zh["Simplified Chinese"], "English"]
    )
    assert.deepEqual(
      choices.filter(node => node.states?.includes("checked")).map(node => node.key),
      [`language-${expected}`]
    )
    const trigger = control("language", nodes).bounds
    const sidebar = control("sidebar", nodes).bounds
    for (const { bounds } of choices) {
      assert(bounds.y + bounds.height <= trigger.y)
      assert(bounds.x >= trigger.x && bounds.x + bounds.width <= sidebar.x + sidebar.width)
    }
  }
  function checkTheme(current: string, next: string) {
    const nodes = tree()
    const button = control("theme", nodes)
    assert.equal(button.role, "button")
    assert(button.label?.includes(current) && button.label.endsWith(next), `Unexpected theme label ${button.label}`)
    assert(!nodes.some(node => node.role === "menu"))
  }
  async function tokenVisibility(original: string) {
    const example = "sample-token-for-testing-long-text-and-caret-position"
    const token = control("token").bounds
    run("fill", "key=token", example, "--settle")
    run("focus", "key=token", "--settle")
    run("key", "Home", "Right", "Right", "--settle")
    run("click", "key=token-visibility", "--settle")
    assert.equal(control("token-visibility").label, zh["Hide device token"])
    assert(!control("token").states?.includes("password"))
    assert.equal(control("token").value, example)
    assert.deepEqual(control("token").bounds, token)
    run("type", "X", "--settle")
    const edited = example.slice(0, 2) + "X" + example.slice(2)
    assert.equal(control("token").value, edited)
    await shot("token-visible")
    run("key", "Tab", "Enter", "--settle")
    assert(control("token").states?.includes("password"))
    assert(!control("token").value?.includes(edited))
    assert.equal(control("token-visibility").label, zh["Show device token"])
    press("token-visibility")
    assert.equal(control("token").value, edited)
    press("history")
    press("settings")
    assert(control("token").states?.includes("password"))
    run("fill", "key=token", original, "--settle")
    checkEdits(false)
    console.log("PASS MyGo token visibility, caret, keyboard control and masking after navigation")
  }
  async function preferences() {
    checkTheme(zh.Auto, zh.Light)
    run("click", "key=theme", "--settle")
    checkTheme(zh.Light, zh.Dark)
    checkEdits(false)
    run("fill", "key=device", "Unsaved", "--settle")
    checkEdits(true)
    press("theme")
    checkTheme(zh.Dark, zh.Auto)
    await shot("dark")
    press("theme")
    checkTheme(zh.Auto, zh.Light)
    openLanguage("zh")
    run("screenshot", resolve(folder, "native-language-menu.png"))
    run("click", "key=language-en", "--settle")
    await waitFor(() => control("save").label === "Save and enable", "Language did not change")
    checkEdits(true, "en")
    assert.equal(control("device").value, "Unsaved")
    assert.equal(control("connection").label, "Connected printers · 1")
    checkTheme("Auto", "Light")
    press("theme")
    checkTheme("Light", "Dark")
    press("theme")
    checkTheme("Dark", "Auto")
    await shot("dark-en")
    openLanguage("en")
    run("screenshot", resolve(folder, "native-language-menu-dark.png"))
    run("click", "key=language-zh", "--settle")
    checkEdits(true)
    assert.equal(control("device").value, "Unsaved")
    run("fill", "key=device", "North", "--settle")
    checkEdits(false)
    assert(control("printer-0").states?.includes("checked"))
    console.log("PASS MyGo theme cycle, language menu, live connection text and unsaved fields")
  }
  return {
    socket,
    async connect(site: string, restored = false, pairingKey?: string) {
      await waitFor(() => {
        try {
          run("open", "--socket", socket)
          return true
        } catch {
          return false
        }
      }, "MyGo Automation did not start")
      assert(run("windows").includes("X Printer"))
      await waitFor(() => tree().some(node => node.key === "printer-0"), "Missing printer list")
      assert.equal(control("device").value, site)
      if (site === "South") assert.equal(control("history").label, "Job history")
      assert(control("token").states?.includes("password"))
      assert.equal(control("token-visibility").label, site === "South" ? "Show device token" : zh["Show device token"])
      assert(control("printer-0").states?.includes("checked"))
      checkEdits(false)
      if (pairingKey) {
        assert.equal(control("printer-0").label, "X Printer Simulator")
        assert.equal(
          control("background-printing").label,
          site === "South" ? "Background printing" : zh["Background printing"]
        )
        assert(!tree().some(node => node.key === "install" || node.key === "printer-1"))
        run("fill", "key=token", pairingKey, "--settle")
        checkEdits(true, site === "South" ? "en" : "zh")
        press("save")
        checkEdits(false)
      }
      const ready = site === "South" ? "Connected printers" : zh["Connected printers"]
      await waitFor(() => control("connection").label === `${ready} · 1`, "Station did not become ready")
      const field = control("device").bounds
      const token = control("token").bounds
      const eye = control("token-visibility").bounds
      assert.equal(field.y + field.height / 2, token.y + token.height / 2)
      assert.equal(eye.y + eye.height / 2, token.y + token.height / 2)
      assert(token.x + token.width <= eye.x)
      assert.equal(eye.x + eye.width, control("url").bounds.x + control("url").bounds.width - 2)
      assert(control("history").bounds.y >= control("settings").bounds.y + 36)
      assert(control("settings").bounds.x + control("settings").bounds.width < field.x)
      assert.equal(control("toggle").bounds.x + ghostIconInset, field.x)
      assert(token.x >= field.x + field.width + 16)
      await shot(restored ? `${site}-restored` : site)
      checkActions(site === "South" ? "en" : "zh")
      if (site === "South") {
        press("hide")
        assert(run("windows").includes("hidden"))
      }
      if (restored) {
        checkTheme(zh.Dark, zh.Auto)
        openLanguage("zh")
        run("click", "key=language-zh", "--settle")
        console.log("PASS MyGo restored language and appearance after restart")
      }
    },
    async waitForRevocation() {
      await waitFor(() => control("connection").label === zh.Offline, "Missing authorization warning")
      assert(!tree().some(node => node.key === "toggle"), "Revoked station still offers printing controls")
      assert.equal(control("issue-title").label, zh["Device authorization failed"])
      press("dismiss-issue")
      assert(!tree().some(node => node.key === "issue-title"))
      press("issue")
      assert.equal(control("issue-title").label, zh["Device authorization failed"])
    },
    async reconnect(token: string) {
      run("fill", "key=token", token, "--settle")
      checkEdits(true)
      press("save")
      await waitFor(
        () => control("connection").label === `${zh["Connected printers"]} · 1`,
        "Station did not reconnect"
      )
      assert(control("token").states?.includes("password"))
      assert(!tree().some(node => node.key === "issue"))
      checkEdits(false)
      console.log("PASS MyGo live device revocation and reconnection with a new token")
    },
    async exercise(origin: string, token: string, input: Bun.FileSink) {
      await showWindow(input)
      await tokenVisibility(token)
      await preferences()
      run("fill", "key=device", "Draft", "--settle")
      await shot("editing")
      await shot("hover", "save")
      await shot("cancel-hover", "cancel")
      await shot("hide-hover", "hide")
      assert.equal(control("maximize").label, zh.Maximize)
      press("maximize")
      await waitFor(() => control("maximize").label === zh.Restore, "Missing restore control")
      await shot("restore", "hide")
      checkActions()
      press("maximize")
      await waitFor(() => control("maximize").label === zh.Maximize, "Window did not restore")
      const baseline = control("toggle").bounds
      for (const tab of ["history", "settings", "history", "settings"]) {
        press(tab)
        checkEdits(tab === "settings")
        assert.deepEqual(control("toggle").bounds, baseline, "Printing action moved on tab change")
      }
      run("click", "key=history", "--settle")
      assert.equal(control("empty").role, "text")
      await shot("empty")
      checkActions()
      press("settings")
      assert.equal(control("device").value, "Draft")
      checkPrintingAction(zh["Pause printing"])
      run("fill", "key=url", "invalid", "--settle")
      run("fill", "key=token", "temporary", "--settle")
      press("printer-0")
      press("save")
      assert.equal(control("issue-title").label, zh["Check connection settings"])
      checkEdits(true)
      await shot("invalid")
      press("token-visibility")
      assert.equal(control("token").value, "temporary")
      run("click", "key=cancel", "--settle")
      checkEdits(false)
      assert.equal(control("url").value, origin)
      assert.equal(control("device").value, "North")
      assert(control("token").states?.includes("password"))
      assert(control("printer-0").states?.includes("checked"))
      checkPrintingAction(zh["Pause printing"])
      run("fill", "key=url", "invalid", "--settle")
      checkEdits(true)
      run("fill", "key=url", origin, "--settle")
      checkEdits(false)
      press("printer-0")
      assert(!control("printer-0").states?.includes("checked"))
      checkEdits(true)
      press("save")
      assert.equal(control("issue-hint").label, zh["Select at least one printer."])
      checkEdits(true)
      press("printer-0")
      checkEdits(false)
      checkPrintingAction(zh["Pause printing"])
      console.log(
        "PASS MyGo conditional edit actions, manual revert, cancel, validation and restored printer and masked token"
      )
      run("fill", "key=device", "Not saved", "--settle")
      run("click", "key=toggle", "--settle")
      await waitFor(
        () => control("connection").label === zh["Connected to server"],
        "Paused station lost its server connection"
      )
      checkPrintingAction(zh["Resume printing"])
      checkEdits(true)
      assert.equal(control("device").value, "Not saved")
      press("cancel")
      checkEdits(false)
      assert.equal(control("device").value, "North")
      checkPrintingAction(zh["Resume printing"])
      await shot("paused")
      run("pointer", "move", "key=toggle", "--settle")
      run("screenshot", resolve(folder, "native-resume-hover.png"))
      openLanguage("zh")
      run("click", "key=language-en", "--settle")
      await waitFor(
        () => tree().some(node => node.key === "toggle" && node.label === "Resume printing" && node.bounds.height > 0),
        "English footer did not appear"
      )
      checkPrintingAction("Resume printing")
      await shot("paused-en")
      openLanguage("en")
      run("click", "key=language-zh", "--settle")
      press("toggle")
      await waitFor(() => control("connection").label === `${zh["Connected printers"]} · 1`, "Resume failed")
      checkPrintingAction(zh["Pause printing"])
      checkEdits(false)
      press("hide")
      assert(run("windows").includes("hidden"))
      console.log(
        "PASS MyGo Automation aligned controls, maximize, restore, tray, hover, history, form validation, printer selection, save, pause and resume"
      )
    },
    async receipt(site: string, id: string, input: Bun.FileSink) {
      await showWindow(input)
      press("history")
      await waitFor(() => tree().some(node => node.label === id), `Missing job ${id} on ${site}`)
      const nodes = tree()
      assert.equal(nodes.filter(node => /^[A-F0-9]{16}$/.test(node.label ?? "")).length, 1)
      assert(
        nodes.some(node => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(node.label ?? "")),
        "Missing job time"
      )
      assert(!nodes.some(node => node.key === "tray"))
      await shot(`${site}-history`)
      press("hide")
      assert(run("windows").includes("hidden"))
    },
    close() {
      run("close")
    }
  }
}
