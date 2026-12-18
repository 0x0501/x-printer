import assert from "node:assert/strict"
import { resolve } from "node:path"
import zh from "../../native/assets/zh.json"

const folder = resolve("../../.local/e2e")
const automation = resolve(folder, "mygo-automation.exe")
export const nativeExecutable = resolve(folder, "x-printer-test.exe")

export async function buildDesktop() {
  assert.equal(process.platform, "win32")
  for (const [binary, source] of [[automation, "github.com/egoist/mygo/plugins/automation/cmd/mygo-automation"], [nativeExecutable, "."]]) {
    const build = Bun.spawn(["go", "build", "-mod=readonly", "-tags", "virtual", "-o", binary, source], {
      env: { ...process.env, CGO_ENABLED: "0" }, cwd: resolve("../native"), stdout: "inherit", stderr: "inherit"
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
    const child = Bun.spawnSync([automation, ...args], { env: { ...process.env, MYGO_AUTOMATION_SESSION: session }, stderr: "pipe", timeout: 10000 })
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
    run("pointer", "move", hover === "logo" ? "key=minimize" : "key=logo", "--settle")
    run("screenshot", resolve(folder, `native-${name}.png`))
    run("pointer", "move", "key=logo", "--settle")
  }
  function checkActions() {
    const nodes = tree()
    const actions = nodes.filter(node => node.role === "button")
    const boundsFor = (key: string) => control(key, nodes).bounds
    const caption = ["minimize", "maximize", "hide"]
    assert(actions.length >= 6)
    for (const { key, label, bounds } of actions) {
      assert(label, `Missing action label on ${key}`)
      if (key && caption.includes(key)) {
        assert.equal(bounds.width, 48, `Unexpected width on ${key}`)
        assert.equal(bounds.height, bounds.width, `Expected a square control on ${key}`)
      } else {
        assert.equal(bounds.height, 32, `Unexpected height on ${key}`)
        if (key === "language" || key === "theme" || key === "token-visibility") assert.equal(bounds.width, bounds.height)
        else assert(bounds.width > bounds.height, `Missing room for the text on ${key}`)
      }
    }
    const boxes = caption.map(boundsFor)
    for (const [index, box] of boxes.entries()) {
      assert.equal(box.y, boxes[0].y)
      assert.equal(box.x, boxes[0].x + index * box.width)
    }
    const brand = boundsFor("brand")
    const sidebar = boundsFor("sidebar")
    assert.equal(brand.x + brand.width, sidebar.x + sidebar.width)
    assert.equal(boundsFor("toggle").y, boundsFor(actions.some(node => node.key === "save") ? "save" : "tray").y)
  }
  async function waitFor(check: () => boolean, message: string) {
    for (let count = 0; count < 90; count++) {
      if (check()) return
      await Bun.sleep(150)
    }
    assert.fail(message)
  }
  function openLanguage(expected: "zh" | "en") {
    run("click", "key=language", "--settle")
    const choices = tree().filter(node => node.role === "menuItemRadio")
    assert.deepEqual(choices.map(node => node.label), [zh["Simplified Chinese"], "English"])
    assert.deepEqual(choices.filter(node => node.states?.includes("checked")).map(node => node.key), [`language-${expected}`])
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
    console.log("PASS MyGo token visibility, caret, keyboard control and masking after navigation")
  }
  async function preferences() {
    run("fill", "key=device", "Unsaved", "--settle")
    checkTheme(zh.Auto, zh.Light)
    run("click", "key=theme", "--settle")
    checkTheme(zh.Light, zh.Dark)
    press("theme")
    checkTheme(zh.Dark, zh.Auto)
    await shot("dark")
    press("theme")
    checkTheme(zh.Auto, zh.Light)
    openLanguage("zh")
    run("screenshot", resolve(folder, "native-language-menu.png"))
    run("click", "key=language-en", "--settle")
    await waitFor(() => control("save").label === "Save and enable", "Language did not change")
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
    assert.equal(control("save").label, zh["Save and enable"])
    assert.equal(control("device").value, "Unsaved")
    run("fill", "key=device", "North", "--settle")
    assert(control("printer-0").states?.includes("checked"))
    console.log("PASS MyGo theme cycle, language menu, live connection text and unsaved fields")
  }
  return {
    socket,
    async connect(site: string, restored = false) {
      await waitFor(() => {
        try {
          run("open", "--socket", socket)
          return true
        } catch { return false }
      }, "MyGo Automation did not start")
      assert(run("windows").includes("X Printer"))
      await waitFor(() => tree().some(node => node.key === "printer-0"), "Missing printer list")
      assert.equal(control("device").value, site)
      if (site === "South") assert.equal(control("history").label, "Job history")
      assert(control("token").states?.includes("password"))
      assert.equal(control("token-visibility").label, site === "South" ? "Show device token" : zh["Show device token"])
      assert(control("printer-0").states?.includes("checked"))
      assert.equal(control("logo").bounds.width, 28)
      assert.equal(control("save").label, site === "South" ? "Save and enable" : zh["Save and enable"])
      const save = control("save").bounds
      const field = control("device").bounds
      const token = control("token").bounds
      const eye = control("token-visibility").bounds
      assert.equal(field.y + field.height / 2, token.y + token.height / 2)
      assert.equal(eye.y + eye.height / 2, token.y + token.height / 2)
      assert(token.x + token.width <= eye.x)
      assert.equal(eye.x + eye.width, control("url").bounds.x + control("url").bounds.width - 2)
      assert(control("history").bounds.y >= control("settings").bounds.y + 36)
      assert(control("settings").bounds.x + control("settings").bounds.width < field.x)
      assert(control("toggle").bounds.y > field.y)
      assert(token.x >= field.x + field.width + 16)
      assert(save.y > control("printer-0").bounds.y)
      await shot(restored ? `${site}-restored` : site)
      checkActions()
      if (restored) {
        checkTheme(zh.Dark, zh.Auto)
        openLanguage("zh")
        run("click", "key=language-zh", "--settle")
        console.log("PASS MyGo restored language and appearance after restart")
      }
    },
    async waitForRevocation() {
      await waitFor(() => control("connection").label === zh["Check device name and token"], "Missing authorization warning")
    },
    async reconnect(token: string) {
      run("fill", "key=token", token, "--settle")
      press("save")
      await waitFor(() => control("connection").label === `${zh["Connected printers"]} · 1`, "Station did not reconnect")
      assert(control("token").states?.includes("password"))
      console.log("PASS MyGo live device revocation and reconnection with a new token")
    },
    async exercise(origin: string, token: string) {
      await tokenVisibility(token)
      await preferences()
      await shot("hover", "save")
      await shot("hide-hover", "hide")
      assert.equal(control("maximize").label, zh.Maximize)
      press("maximize")
      await waitFor(() => control("maximize").label === zh.Restore, "Missing restore control")
      await shot("restore")
      checkActions()
      press("maximize")
      await waitFor(() => control("maximize").label === zh.Maximize, "Window did not restore")
      press("hide")
      assert(run("windows").includes("hidden"))
      const baseline = control("save").bounds
      for (const tab of ["history", "settings", "history", "settings"]) {
        press(tab)
        const next = control(tab === "history" ? "tray" : "save").bounds
        assert.equal(next.y, baseline.y, "Footer moved on tab change")
        assert.equal(next.x + next.width, baseline.x + baseline.width, "Footer edge moved on tab change")
      }
      run("click", "key=history", "--settle")
      assert.equal(control("empty").role, "text")
      await shot("empty")
      checkActions()
      press("settings")
      const original = control("notice").label
      run("fill", "key=url", "invalid", "--settle")
      press("save")
      await waitFor(() => control("notice").label !== original, "Invalid URL accepted")
      const warning = control("notice").label
      await shot("invalid")
      run("fill", "key=url", origin, "--settle")
      press("printer-0")
      assert(!control("printer-0").states?.includes("checked"))
      press("save")
      await waitFor(() => control("notice").label !== warning, "Empty printer selection accepted")
      press("printer-0")
      press("save")
      await waitFor(() => control("notice").label === original && !!control("connection").label?.endsWith("1"), "Station did not start")
      const running = control("toggle").label
      assert.equal(running, zh["Pause printing"])
      run("click", "key=toggle", "--settle")
      await waitFor(() => control("toggle").label !== running && !control("connection").label?.endsWith("1"), "Pause failed")
      assert.equal(control("toggle").label, zh["Resume printing"])
      await shot("paused")
      press("toggle")
      await waitFor(() => control("toggle").label === running && !!control("connection").label?.endsWith("1"), "Resume failed")
      console.log("PASS MyGo Automation aligned controls, maximize, restore, tray, hover, history, form validation, printer selection, save, pause and resume")
    },
    async receipt(site: string, id: string) {
      press("history")
      await waitFor(() => tree().some(node => node.label === id), `Missing job ${id} on ${site}`)
      assert.equal(tree().filter(node => /^[A-F0-9]{16}$/.test(node.label ?? "")).length, 1)
      await shot(`${site}-history`)
      press("tray")
      assert(run("windows").includes("hidden"))
    },
    close() { run("close") }
  }
}
