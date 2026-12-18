import assert from "node:assert/strict"
import { mkdir } from "node:fs/promises"
import { resolve } from "node:path"
import { S3Client } from "bun"
import { Database } from "bun:sqlite"
import { Document, Packer, Paragraph } from "docx"
import { PDFDocument } from "pdf-lib"
import postgres from "postgres"
import type { Access } from "../domain"
import zh from "../messages/zh.json"
import en from "../messages/en.json"
import { buildDesktop, desktop, nativeExecutable } from "./desktop"

const folder = resolve("../../.local/e2e")
const native = process.argv.includes("--native")
await mkdir(folder, { recursive: true })
const unique = `xp_test_${crypto.randomUUID().replaceAll("-", "")}`
const dbUrl = new URL(process.env.DATABASE_URL!)
const endpoint = new URL(process.env.S3_ENDPOINT!)
for (const host of [dbUrl.hostname, endpoint.hostname]) assert(["127.0.0.1", "localhost"].includes(host), "Use the local development services")
const admin = postgres(dbUrl.href, { max: 1 })
dbUrl.pathname = `/${unique}`
const database = postgres(dbUrl.href)
const storage = new S3Client({
  bucket: process.env.S3_BUCKET,
  accessKeyId: process.env.S3_ACCESS_KEY_ID,
  secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
  endpoint: endpoint.origin, region: process.env.S3_REGION
})
const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() })
const port = String(probe.port)
await probe.stop(true)
const origin = `http://127.0.0.1:${port}`
const env = {
  ...process.env, PORT: port, APP_URL: origin, DATABASE_URL: dbUrl.href,
  S3_PUBLIC_ENDPOINT: endpoint.origin, ADMIN_USERNAME: "tester", ADMIN_PASSWORD: crypto.randomUUID(),
  BETTER_AUTH_SECRET: crypto.randomUUID(), DEVICE_TOKEN: crypto.randomUUID(), AGENT_BROWSER_SESSION: unique
}
if (native) await buildDesktop()
const executable = resolve("../../node_modules/.bin/agent-browser" + (process.platform === "win32" ? ".exe" : ""))
function browser(...args: string[]) {
  const child = Bun.spawnSync([executable, "--json", ...args], { env, stderr: "pipe" })
  const output = child.stdout.toString()
  if (child.exitCode !== 0) throw new Error(`${args[0]} failed: ${output || child.stderr.toString()}`)
  return JSON.parse(output).data
}
const evaluate = (script: string) => browser("eval", script).result
function click(text: string) {
  const refs: Record<string, { name: string; role: string }> = browser("snapshot", "-i").refs
  const ref = Object.keys(refs).find(key => refs[key].name === text && ["link", "button", "radio", "menuitem", "menuitemradio"].includes(refs[key].role))
  assert(ref, `Missing control ${text}`)
  browser("click", `@${ref}`)
}
const shot = (name: string) => browser("screenshot", "--full", resolve(folder, `${name}.png`))
const waitAction = (label: string) => browser("wait", `[data-slot=button][aria-label="${label}"]`)
function checkLayout(name: string) {
  evaluate(`Promise.allSettled(document.getAnimations()
    .filter(animation => animation.effect.getTiming().iterations !== Infinity)
    .map(animation => animation.finished)).then(() => true)`)
  assert(evaluate("document.documentElement.scrollWidth <= innerWidth"), `${name} overflows horizontally`)
  assert(evaluate("document.querySelector('.brand img')?.naturalWidth === 256"), "Brand PNG missing")
  assert.equal(evaluate("document.querySelector('.topbar').offsetHeight"), 56, "Top navigation must fit in one row")
  assert(evaluate(`Array.from(document.querySelectorAll('.topbar nav a')).every(link => {
    const text = document.createRange()
    text.selectNodeContents(link)
    return text.getBoundingClientRect().height <= parseFloat(getComputedStyle(link).lineHeight) + 2
      && link.getBoundingClientRect().right <= document.querySelector('.tools').getBoundingClientRect().left
  })`), `${name} has a crowded header`)
  assert.equal(evaluate("document.title"), "X Printer")
  assert(evaluate(`innerWidth <= 1080 || !document.querySelector('.admin-nav') ||
    document.querySelector('.brand').getBoundingClientRect().right === document.querySelector('.admin-nav').getBoundingClientRect().right`), `${name} has misaligned dividers`)
  assert.deepEqual(evaluate(`Array.from(document.querySelectorAll('button, a[data-slot="button"]'))
    .filter(node => node.getClientRects().length)
    .flatMap(node => {
      const style = getComputedStyle(node)
      const label = node.getAttribute("aria-label") || node.labels?.[0]?.innerText
      const { offsetWidth: width, offsetHeight: height } = node
      const caption = node.dataset.size === "sm" && node.querySelector("span")?.offsetWidth
      const mobile = innerWidth <= 680
      const target = mobile ? 44 : 32
      const minimum = mobile ? 36 : 32
      const sized = caption
        ? width > height && height === minimum && node.innerText.trim() === label && node.querySelector("svg") && node.scrollWidth <= width
          && style.paddingInlineStart === (mobile ? "12px" : "10px") && style.paddingInlineEnd === style.paddingInlineStart
          && style.columnGap === (mobile ? "8px" : "6px") && style.paddingBlockStart === (mobile ? "8px" : "0px")
        : width === height && height >= minimum
      const after = getComputedStyle(node, "::after")
      const hit = height >= target || (after.content !== "none" && height - parseFloat(after.top) - parseFloat(after.bottom) >= target
        && width - parseFloat(after.left) - parseFloat(after.right) >= target)
      const stable = style.scale === "none" && style.transform === "none"
        && (style.transitionDuration === "0s" || !/(^|, )(all|transform|scale|translate)(,|$)/.test(style.transitionProperty))
      return label && sized && hit && stable && style.borderRadius === "6px"
        ? [] : [{ label, width, height, padding: style.padding, gap: style.columnGap, hit, stable }]
    })`), [], `${name} has unlabeled or inconsistent controls`)
  assert(evaluate(`Array.from(document.querySelectorAll('.entry,.desk,.admin-content,.preview,.xp-paper canvas,.result,.receipt-title,.error,.range-input,.stages svg'))
    .every(node => getComputedStyle(node).animationName === 'none' && getComputedStyle(node).transitionDuration === '0s')`), `${name} animates working content`)
  shot(name)
}

function openPreference(label: string, options: string[], checked: string) {
  click(label)
  browser("wait", "[role=menuitemradio]")
  assert.deepEqual(evaluate(`Array.from(document.querySelectorAll('[role=menuitemradio]'), item =>
    item.offsetHeight >= (innerWidth <= 680 ? 44 : 32) && item.innerText.trim())`), options)
  assert.deepEqual(evaluate(`Array.from(document.querySelectorAll('[role=menuitemradio][aria-checked=true]'), item =>
    !!item.querySelector('.lucide-check') && item.innerText.trim())`), [checked])
}
async function changeLanguage(next: "en" | "zh") {
  const from = next === "en" ? zh : en
  const to = next === "en" ? en : zh
  openPreference(from.language, [zh.language_name, en.language_name], from.language_name)
  click(to.language_name)
  await menuClosed()
  await until(() => evaluate("document.documentElement.lang") === (next === "zh" ? "zh-CN" : "en"), "Language was not applied")
  waitAction(to.language)
}
async function checkTheme(mode: "light" | "dark") {
  await until(() => evaluate("getComputedStyle(document.documentElement).colorScheme") === mode, `Missing ${mode} appearance`)
  assert.equal(evaluate("getComputedStyle(document.querySelector('.topbar')).backgroundColor"),
    mode === "dark" ? "rgb(17, 17, 17)" : "rgb(255, 255, 255)")
  assert.equal(evaluate("getComputedStyle(document.body).color"), mode === "dark" ? "rgb(237, 237, 237)" : "rgb(23, 23, 23)")
}
async function checkPreferences() {
  const modes = [zh.theme_system, zh.theme_light, zh.theme_dark]
  browser("set", "media", "dark")
  await checkTheme("dark")
  openPreference(zh.theme, modes, zh.theme_system)
  checkLayout("home-auto-dark")
  click(zh.theme_light)
  await checkTheme("light")
  browser("set", "media", "light")
  browser("set", "media", "dark")
  await checkTheme("light")
  openPreference(zh.theme, modes, zh.theme_light)
  browser("press", "End")
  browser("press", "Enter")
  await checkTheme("dark")
  browser("set", "media", "light")
  browser("reload")
  waitAction(zh.theme)
  await checkTheme("dark")
  openPreference(zh.theme, modes, zh.theme_dark)
  click(zh.theme_system)
  await checkTheme("light")
  browser("set", "media", "dark")
  await checkTheme("dark")
  browser("set", "media", "light")
  await checkTheme("light")
  browser("set", "media")
  browser("fill", "#link", "Draft")
  await changeLanguage("en")
  assert.equal(evaluate("document.querySelector('#link').value"), "Draft")
  await changeLanguage("zh")
  browser("fill", "#link", "")
  console.log("PASS theme override, reload, live system changes, keyboard and language menus")
}

async function checkFeedback() {
  const action = ".link-input button"
  const background = () => evaluate(`getComputedStyle(document.querySelector('${action}')).backgroundColor`)
  const normal = background()
  browser("hover", action)
  await until(() => evaluate(`document.querySelector('[role=tooltip]')?.textContent === ${JSON.stringify(zh.enter)}`), "Missing action tooltip")
  assert.notEqual(background(), normal)
  browser("focus", "#link")
  browser("press", "Tab")
  assert(evaluate(`document.querySelector('${action}').matches(':focus-visible')`), "Missing keyboard focus")
  browser("set", "media", "reduced-motion")
  assert(evaluate("matchMedia('(prefers-reduced-motion: reduce)').matches"))
  assert(evaluate(`getComputedStyle(document.querySelector('${action}')).transitionProperty.includes('background-color')`))
  browser("set", "media")
  browser("hover", ".brand")
  browser("press", "Escape")
}

async function checkTouch() {
  browser("set", "device", "iPhone 14")
  browser("open", origin + "/admin")
  await text(en.signin)
  assert(evaluate(`navigator.maxTouchPoints > 0 && matchMedia("(pointer: coarse)").matches`), "Missing touch emulation")
  browser("fill", "input[name=username]", env.ADMIN_USERNAME)
  browser("fill", "input[name=password]", env.ADMIN_PASSWORD)
  browser("tap", "button[type=submit]")
  browser("wait", ".code-row img")
  checkLayout("admin-touch")
  for (const selector of [".admin-title button", codeMenu, `.tools button[aria-label="${en.theme}"]`, `.tools button[aria-label="${en.language}"]`]) {
    assert(evaluate(`(() => {
      const button = document.querySelector('${selector}')
      const rect = button.getBoundingClientRect()
      const centerX = rect.left + rect.width / 2
      const centerY = rect.top + rect.height / 2
      return [[0, -21], [0, 21], [-21, 0], [21, 0]].every(([dx, dy]) =>
        document.elementFromPoint(centerX + dx, centerY + dy)?.closest('button') === button)
    })()`), "Mobile button has a dead edge: " + selector)
  }
  browser("tap", `.tools button[aria-label="${en.theme}"]`)
  browser("wait", "[role=menuitemradio]")
  browser("tap", "[role=menuitemradio]:last-child")
  await checkTheme("dark")
  browser("tap", `.tools button[aria-label="${en.language}"]`)
  browser("wait", "[role=menuitemradio]")
  checkLayout("language-dark-touch")
  browser("tap", "[role=menuitemradio]:first-child")
  waitAction(zh.new_code)
  await checkTheme("dark")
  await changeLanguage("en")
  browser("tap", codeMenu)
  browser("wait", "[role=menu]")
  checkLayout("admin-menu-touch")
  browser("tap", ".admin-title h1")
  await menuClosed()
  browser("tap", ".admin-title button")
  browser("wait", ".code-form")
  checkLayout("admin-form-touch")
  browser("tap", "[data-slot=dialog-close]")
  await until(() => evaluate("!document.querySelector('[role=dialog]')"), "Touch close failed")
  console.log("PASS touch emulation, button hit targets, menu and dialog")
}
function section(name: string) {
  browser("click", `[data-section=${name}]`)
  assert.deepEqual(evaluate(`Array.from(document.querySelectorAll('.admin-nav a[aria-current="page"]'), link => link.dataset.section)`), [name])
}
async function until(condition: () => unknown, message: string) {
  for (let tries = 0; tries < 60; tries++) {
    if (condition()) return
    await Bun.sleep(200)
  }
  throw new Error(`${message}\n${evaluate("document.body.innerText")}\n${JSON.stringify(browser("errors").errors)}`)
}
const text = (value: string) => until(() => evaluate(`document.body.innerText.includes(${JSON.stringify(value)})`), value)
const menuClosed = () => until(() => evaluate("!document.querySelector('[role=menu]')"), "Menu did not close")
const codeMenu = ".code-row:first-child [aria-haspopup=menu]"
function openMenu(trigger: string, labels: string[]) {
  browser("click", trigger)
  browser("wait", "[role=menu][data-state=open]")
  assert.deepEqual(evaluate(`Array.from(document.querySelectorAll('[role=menuitem]'), item =>
    item.querySelector("svg") && item.offsetHeight >= (innerWidth <= 680 ? 44 : 32) && item.innerText.trim())`), labels)
  assert(evaluate(`(() => {
    const { left, right, top, bottom } = document.querySelector('[role=menu]').getBoundingClientRect()
    return left >= 0 && right <= innerWidth && top >= 0 && bottom <= innerHeight
  })()`), "Menu outside viewport")
}
const openCodeMenu = (action = zh.disable) => openMenu(codeMenu, [zh.open, zh.copy_link, zh.download, zh.edit, action])
function recordOverlays() {
  evaluate(`(() => {
    window.overlayTransitions = []
    document.addEventListener("transitionrun", event => {
      const slot = event.target.dataset.slot
      if (!["dropdown-menu-content", "dialog-content", "dialog-overlay"].includes(slot)) return
      window.overlayTransitions.push(slot + ":" + event.propertyName)
      for (const animation of event.target.getAnimations()) animation.playbackRate = 0.1
    })
  })()`)
}
function expectOverlays(...expected: string[]) {
  const actual = evaluate(`new Promise(resolve => requestAnimationFrame(() =>
    requestAnimationFrame(() => resolve(window.overlayTransitions.splice(0).sort()))))`)
  assert.deepEqual(actual, expected.sort(), "Unexpected overlay transitions")
}
async function dismissMenu() {
  browser("press", "Escape")
  await menuClosed()
  assert(evaluate("document.activeElement.matches('[aria-haspopup=menu]')"), "Menu did not return focus")
}
const printed = () => until(() => evaluate("document.querySelector('.result')?.dataset.state === 'completed'"), "Job completion was not shown")
const device = async (method: string, data: object) => fetch(`${origin}/api/device/${method}`, {
  method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.DEVICE_TOKEN}` },
  body: JSON.stringify({ deviceId: unique, ...data })
})

const east = unique + "_east"
const west = unique + "_west"
const drivers = (color: boolean) => [{ name: "Office", color, duplex: !color }]
const publish = (deviceId: string, color: boolean) => device("heartbeat", { deviceId, enabled: true, printers: drivers(color) })
const targets = new Map<string, string>()
const nativeSites = native ? ["North", "South"] : []
function launch(site: string, language = site === "South" ? "en" : "zh") {
  const ui = desktop(`${unique}-${site}`)
  const output = resolve(folder, `${unique}-${site}.pdf`)
  const sqlite = resolve(folder, `${unique}-${site}.sqlite3`)
  const profile = { ...env, X_PRINTER_URL: origin, X_PRINTER_DEVICE_ID: site, X_PRINTER_DB: sqlite, X_PRINTER_OUTPUT: output }
  const child = Bun.spawn([nativeExecutable, "--background", "--virtual-printer"], {
    env: { ...profile, MYGO_AUTOMATION: ui.socket, X_PRINTER_TEST_LANGUAGE: language },
    stdin: "pipe", stdout: "inherit", stderr: "inherit"
  })
  return { site, output, sqlite, child, profile, ui }
}
const clients: ReturnType<typeof launch>[] = []
async function stopClients() {
  for (const { child } of clients) if (child.exitCode === null) child.stdin.end()
  for (const { child, ui } of clients) {
    const code = await Promise.race([child.exited, Bun.sleep(12000).then(() => -1)])
    if (code === -1) child.kill()
    ui.close()
    assert.equal(code, 0)
  }
  clients.length = 0
}

async function makeFiles() {
  const pdf = await PDFDocument.create()
  for (const number of [1, 2, 3]) {
    const page = pdf.addPage()
    page.drawText(`Print test ${number}`, { x: 80, y: 650, size: 36 })
    page.drawRectangle({ x: 120 * number, y: 360, width: 100, height: 100 })
  }
  await Bun.write(resolve(folder, "pages.pdf"), await pdf.save())
  const doc = new Document({ sections: [{ children: [new Paragraph(`X Printer ${zh.doc_preview}`), new Paragraph("Printing from a browser")] }] })
  await Bun.write(resolve(folder, "test.docx"), await Packer.toBuffer(doc))
}

async function signIn() {
  browser("open", origin)
  waitAction(zh.enter)
  browser("set", "viewport", "1440", "900")
  checkLayout("home")
  await checkPreferences()
  await checkFeedback()
  browser("set", "viewport", "360", "780")
  browser("hover", ".brand")
  browser("focus", "#link")
  browser("press", "Escape")
  checkLayout("home-mobile")
  browser("fill", "#link", "invalid")
  browser("press", "Enter")
  await text(zh.bad_link)
  click(zh.admin)
  await text(zh.signin)
  checkLayout("login-mobile")
  browser("set", "viewport", "1280", "800")
  assert((await publish(east, false)).ok)
  assert((await publish(west, true)).ok)
  for (const site of nativeSites) clients.push(launch(site))
  for (let count = 0; count < 80; count++) {
    const rows = await database`SELECT id, device_id, enabled FROM printers`
    if (rows.length === 2 + nativeSites.length) {
      for (const row of rows) {
        assert.equal(row.enabled, false)
        targets.set(row.device_id, row.id)
      }
      break
    }
    await Bun.sleep(250)
  }
  assert.equal(targets.size, 2 + nativeSites.length)
  for (const client of clients) await client.ui.connect(client.site)
  if (native) {
    await clients[0].ui.exercise(origin)
    await publish(east, false)
    await publish(west, true)
  }
  browser("open", origin + "/admin")
  await text(zh.signin)
  checkLayout("login")
  browser("fill", "input[name=username]", env.ADMIN_USERNAME)
  browser("fill", "input[name=password]", env.ADMIN_PASSWORD)
  browser("click", "button[type=submit]")
  waitAction(zh.new_code)
  recordOverlays()
  click(zh.new_code)
  browser("wait", ".code-form input[name=name]")
  expectOverlays("dialog-content:opacity", "dialog-overlay:opacity")
  browser("press", "Escape")
  await until(() => evaluate("!document.querySelector('[role=dialog]')"), "Escape did not dismiss the dialog")
  browser("focus", ".admin-title button")
  browser("press", "Enter")
  browser("wait", ".code-form input[name=name]")
  expectOverlays()
  browser("fill", ".code-form input[name=name]", "E2E")
  checkLayout("admin-code-form")
  browser("click", ".code-form button[type=submit]")
  browser("wait", ".code-row img")
  await until(() => evaluate("!document.querySelector('[role=dialog]')"), "Creation dialog did not close")
  assert.equal(evaluate("document.querySelectorAll('.code-row .row-actions button').length"), 1)
  checkLayout("admin-codes")
  openCodeMenu()
  expectOverlays("dropdown-menu-content:opacity", "dropdown-menu-content:scale")
  assert(evaluate(`(() => {
    const menu = document.querySelector('[role=menu]')
    const style = getComputedStyle(menu)
    const [originX, originY] = style.transformOrigin.split(" ").map(parseFloat)
    return originX === menu.offsetWidth && originY === 0 && style.transform === "none"
  })()`), "Menu must expand from its trigger")
  const url = evaluate("document.querySelector('[role=menu] a[target=_blank]').href")
  assert(evaluate("document.querySelector('[role=menu] a[download]').href === document.querySelector('.qr img').src"))
  checkLayout("admin-code-menu")
  browser("press", "End")
  await until(() => evaluate("document.activeElement.innerText") === zh.disable, "End did not select the last item")
  browser("press", "ArrowUp")
  assert.equal(evaluate("document.activeElement.innerText"), zh.edit)
  browser("press", "Enter")
  await menuClosed()
  browser("wait", ".code-form input[name=name]")
  expectOverlays()
  assert.equal(evaluate("document.querySelector('.code-form input[name=name]').value"), "E2E")
  assert(evaluate("!!document.activeElement.closest('[role=dialog]')"), "Editing dialog lost focus")
  browser("press", "Escape")
  await until(() => evaluate("!document.querySelector('[role=dialog]')"), "Editing dialog did not close")
  await until(() => evaluate("document.activeElement.matches('[aria-haspopup=menu]')"), "Editing did not return focus to the menu trigger")
  browser("press", "ArrowDown")
  browser("wait", "[role=menu]")
  expectOverlays()
  await dismissMenu()
  browser("set", "media", "reduced-motion")
  openCodeMenu()
  expectOverlays("dropdown-menu-content:opacity")
  await dismissMenu()
  browser("set", "media")
  console.log("PASS pointer, keyboard and reduced-motion overlay transitions")
  openCodeMenu()
  click(zh.copy_link)
  await text(zh.copied)
  await menuClosed()
  click(zh.view_qr)
  browser("wait", ".qr-view img")
  checkLayout("admin-qr")
  assert(evaluate("document.activeElement.matches('.qr-view [data-slot=dialog-title]')"))
  assert(evaluate("document.querySelector('.qr-view img').width > 300 && document.querySelector('.qr-view img').src === document.querySelector('.qr img').src"))
  browser("press", "Escape")
  await until(() => evaluate("!document.querySelector('[role=dialog]')"), "QR preview did not close")
  openCodeMenu()
  click(zh.disable)
  await menuClosed()
  await text(zh.paused)
  openCodeMenu(zh.enable)
  click(zh.enable)
  await menuClosed()
  await text(zh.enabled)
  section("queue")
  await text(zh.empty_jobs)
  section("printers")
  browser("open", origin + "/admin?section=printers")
  browser("wait", ".admin-bar input")
  browser("fill", ".admin-bar input", "missing-printer")
  await text(zh.no_matches)
  browser("press", "Control+a")
  browser("press", "Backspace")
  await until(() => evaluate("document.querySelectorAll('[data-device]').length") === targets.size, "Printer search reset failed")
  for (const [deviceId, id] of targets) {
    const form = `form[data-printer="${id}"]`
    const row = `[data-device="${id}"]`
    browser("click", `${row} button`)
    browser("wait", form)
    const name = deviceId === east ? "East desk" : deviceId === west ? "West desk" : deviceId
    browser("fill", `${form} input[name=name]`, name)
    browser("fill", `${form} input[name=timeoutSeconds]`, deviceId === west ? "60" : "45")
    browser("click", `${form} [role=switch]`)
    if (deviceId === east) checkLayout("admin-printer-form")
    browser("click", `${form} button[type=submit]`)
    await until(() => evaluate(`!document.querySelector('[role=dialog]') && document.querySelector('${row} strong').innerText === ${JSON.stringify(name)} && document.querySelector('${row}').innerText.includes(${JSON.stringify(zh.allow_printing)})`), "Printer approval failed")
  }
  checkLayout("admin")
  browser("set", "viewport", "360", "780")
  checkLayout("admin-mobile")
  section("codes")
  checkLayout("admin-codes-mobile")
  openCodeMenu()
  checkLayout("admin-code-menu-mobile")
  await dismissMenu()
  browser("set", "viewport", "320", "640")
  checkLayout("admin-codes-small")
  openCodeMenu()
  checkLayout("admin-code-menu-small")
  await dismissMenu()
  await changeLanguage("en")
  waitAction(en.new_code)
  openMenu(codeMenu, [en.open, en.copy_link, en.download, en.edit, en.disable])
  checkLayout("admin-code-menu-en-small")
  await dismissMenu()
  await changeLanguage("zh")
  waitAction(zh.new_code)
  browser("set", "viewport", "1280", "800")
  await configureRestrictedCode()
  click(zh.signout)
  await text(zh.signin)
  assert.equal((await fetch(`${origin}/api/admin`)).status, 401)
  return url as string
}

async function configureRestrictedCode() {
  const printer = ".code-form select[name=printerId]"
  const mode = ".code-form select[name=colorMode]"
  const trigger = `[aria-label="${zh.actions.replace("{name}", "West")}"]`
  const close = () => until(() => evaluate("!document.querySelector('[role=dialog]')"), "QR settings did not save")
  const action = async (label: string) => {
    browser("click", trigger)
    browser("wait", "[role=menu]")
    click(label)
    await menuClosed()
  }
  await publish(west, true)
  await publish(east, false)
  click(zh.new_code)
  browser("wait", printer)
  browser("fill", ".code-form input[name=name]", "West")
  browser("select", printer, targets.get(east)!)
  assert.equal(evaluate(`document.querySelector('${mode}').value`), "mono")
  assert(evaluate(`document.querySelector('${mode} option[value=color]').disabled`))
  browser("select", printer, targets.get(west)!)
  browser("select", mode, "color")
  checkLayout("admin-code-color")
  browser("click", ".code-form button[type=submit]")
  await close()
  await text(`West desk · ${zh.mode_color}`)
  await action(zh.disable)
  await text(zh.paused)
  await action(zh.enable)
  await until(() => evaluate(`!document.body.innerText.includes('${zh.paused}')`), "QR code was not re-enabled")
  const [code] = await database`SELECT * FROM access_codes WHERE name='West'`
  assert.equal(code.printer_id, targets.get(west))
  assert.equal(code.color_mode, "color")
  assert(code.enabled)
  const invalid = (printerId: string) => evaluate(`fetch('/api/admin/codes', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Invalid', enabled: true, startsAt: new Date().toISOString(), expiresAt: null,
      printerId: '${printerId}', colorMode: 'color' })
  }).then(response => response.status)`)
  assert.equal(invalid(crypto.randomUUID()), 409)
  assert.equal(invalid(targets.get(east)!), 409)
  browser("set", "viewport", "360", "780")
  await action(zh.edit)
  browser("wait", printer)
  assert.equal(evaluate(`document.querySelector('${printer}').value`), targets.get(west))
  assert.equal(evaluate(`document.querySelector('${mode}').value`), "color")
  browser("select", mode, "mono")
  checkLayout("admin-code-mono-mobile")
  browser("click", ".code-form button[type=submit]")
  await close()
  await text(`West desk · ${zh.mode_mono}`)
  checkLayout("admin-code-scope-mobile")
  browser("set", "viewport", "1280", "800")
  console.log("PASS QR printer and color configuration, validation, edit and toggle")
}

async function checkPrintPolicy() {
  const [{ id }] = await database`SELECT id FROM access_codes WHERE name='West'`
  const headers = { "x-print-access": id }
  const read = async (): Promise<Access> => (await fetch(origin + "/api/access", { headers })).json()
  const access = await read()
  assert(access.fixedPrinter)
  assert.deepEqual(access.printers, [{ id: targets.get(west), name: "West desk", duplex: false, color: false }])
  await database`UPDATE printers SET enabled=false WHERE device_id=${west}`
  assert.deepEqual((await read()).printers, [])
  await database`UPDATE printers SET enabled=true, seen=now()-interval '2 minutes' WHERE device_id=${west}`
  assert.deepEqual((await read()).printers, [])
  await publish(west, true)
  browser("open", `${origin}/#access=${id}`)
  waitAction(zh.choose)
  await text(`West desk · ${zh.mono}`)
  assert(!evaluate("!!document.querySelector('select#destination')"))
  browser("upload", "#file", resolve(folder, "test.docx"))
  const color = (label: string, state: string) => evaluate(`Array.from(document.querySelectorAll('.option input'))
    .find(input => input.labels[0].innerText === '${label}')?.${state}`)
  await until(() => color(zh.color, "disabled") && color(zh.mono, "checked"), "Monochrome policy missing")
  checkLayout("print-fixed-mono")
  const verify = async () => {
    browser("upload", "#file", resolve(folder, "pages.pdf"))
    await until(() => evaluate("!!document.querySelector('cap-widget')?.shadowRoot"), "Missing Cap")
    browser("click", "cap-widget")
    await until(() => evaluate("!document.querySelector('.send button').disabled"), "Cap failed for restricted code")
    return evaluate("document.querySelector('cap-widget').token")
  }
  const submit = (token: string, client: string, color: boolean) => fetch(origin + "/api/jobs", {
    method: "POST", body: Bun.file(resolve(folder, "pages.pdf")), headers: {
      ...headers, "content-type": "application/pdf", "x-printer-id": targets.get(client)!,
      "x-cap-token": token, "idempotency-key": crypto.randomUUID(),
      "x-print-settings": JSON.stringify({ kind: "docx", color, duplex: false, copies: 1, margin: 0, paper: "A4", orientation: "portrait" })
    }
  })
  const restricted = async (response: Response) => {
    assert.equal(response.status, 403)
    assert.deepEqual(await response.json(), { error: "restricted" })
  }
  await restricted(await submit(await verify(), east, false))
  await restricted(await submit(await verify(), west, true))
  const token = await verify()
  let pending: Promise<Response> | undefined
  await database.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(782816, hashtext(${west}))`
    pending = submit(token, west, false)
    for (let attempt = 0; attempt < 100; attempt++) {
      const [waiting] = await tx`SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=782816 AND NOT granted
        AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`
      if (waiting) {
        await tx`UPDATE access_codes SET printer_id=NULL, color_mode='color' WHERE id=${id}`
        return
      }
      await Bun.sleep(50)
    }
    assert.fail("The submission did not reach the enqueue transaction")
  })
  await restricted(await pending!)
  assert.equal((await database`SELECT id FROM print_jobs WHERE access=${id}`).length, 0)
  await until(() => evaluate("!!document.querySelector('select#destination')"), "Printer policy did not refresh")
  assert(evaluate("!!document.querySelector('.xp-document canvas')"))
  const allowed = await read()
  assert(!allowed.fixedPrinter)
  assert(allowed.printers.some(item => item.id === targets.get(west)))
  assert(allowed.printers.every(item => item.color && item.id !== targets.get(east)))
  browser("select", "#destination", targets.get(west)!)
  browser("upload", "#file", resolve(folder, "test.docx"))
  await until(() => color(zh.mono, "disabled") && color(zh.color, "checked"), "Color policy missing")
  await restricted(await submit(await verify(), west, false))
  await verify()
  browser("click", ".send button")
  await until(() => evaluate("!!document.querySelector('.result strong')"), "Missing color PDF reference")
  const [job] = await database`SELECT id, target, settings FROM print_jobs WHERE access=${id}`
  assert.equal(job.target, targets.get(west))
  assert.equal(job.settings.kind, "pdf")
  assert.equal(job.settings.color, true)
  const lease = (await (await device("claim", { deviceId: west })).json()).job
  assert.equal(lease.id, job.id)
  for (const state of ["printing", "completed"]) {
    assert((await device("event", { deviceId: west, id: job.id, lease: lease.lease, state })).ok)
  }
  evaluate("sessionStorage.removeItem('access')")
  await publish(east, false)
  await publish(west, true)
  console.log("PASS QR restrictions, offline binding, live policy change during upload and color-only PDF")
}

async function checkAdminQueue(id: string, state: "queued" | "review" = "queued") {
  const previous = evaluate("location.href")
  browser("open", origin + "/admin")
  await text(zh.signin)
  browser("fill", "input[name=username]", env.ADMIN_USERNAME)
  browser("fill", "input[name=password]", env.ADMIN_PASSWORD)
  browser("click", "button[type=submit]")
  waitAction(zh.new_code)
  section("queue")
  await text(id)
  if (state === "review") {
    openMenu(".job-row [aria-haspopup=menu]", [zh.confirm, zh.retry, zh.stop])
    checkLayout("admin-review-menu")
    click(zh.retry)
    await menuClosed()
  } else {
    checkLayout("admin-queue-mobile")
    click(zh.stop)
  }
  await text(zh.warning)
  browser("press", "Escape")
  await until(() => evaluate("!document.querySelector('[role=dialog]')"), "Confirmation did not close")
  assert.equal((await database`SELECT state FROM print_jobs WHERE id=${id}`)[0].state, state)
  click(zh.signout)
  await text(zh.signin)
  browser("open", previous)
  await text(new URL(previous).searchParams.get("id")!)
}

async function checkAccessWindow(access: string) {
  const headers = { "x-print-access": access, "idempotency-key": crypto.randomUUID() }
  async function denied() {
    for (const [path, method] of [["access", "GET"], ["jobs", "POST"]]) {
      const response = await fetch(`${origin}/api/${path}`, { method, headers })
      assert.equal(response.status, 403)
      assert.equal((await response.json()).error, "expired")
    }
  }
  await database`UPDATE access_codes SET starts_at=now()+interval '1 hour' WHERE id=${access}`
  await denied()
  await database`UPDATE access_codes SET starts_at=now()-interval '1 hour', expires_at=now() WHERE id=${access}`
  await denied()
  await database`UPDATE access_codes SET expires_at=now()+interval '1 hour' WHERE id=${access}`
  const available = async () => (await (await fetch(origin + "/api/access", { headers })).json()).printers
  await database`UPDATE printers SET seen=now()-interval '50 seconds' WHERE device_id IN (${east},${west})`
  const list = await available()
  assert(!list.some((item: { id: string }) => item.id === targets.get(east)))
  assert(list.some((item: { id: string }) => item.id === targets.get(west)))
  assert((await publish(east, false)).ok)
  assert((await publish(west, true)).ok)
  assert.equal((await available()).length, targets.size)
  console.log("PASS printer authorization and independent health timeouts")
  const unverified = await fetch(origin + "/api/jobs", { method: "POST", headers })
  assert.equal(unverified.status, 403)
  assert.equal((await unverified.json()).error, "captcha")
  console.log("PASS scheduled and expired QR codes, required Cap verification")
}

async function checkReplay(access: string, id: string, revoked: boolean) {
  const [{ submission }] = await database`SELECT submission FROM print_jobs WHERE id=${id}`
  const response = await fetch(origin + "/api/jobs", {
    method: "POST", headers: { "x-print-access": access, "idempotency-key": submission }
  })
  assert.equal(response.status, revoked ? 403 : 200)
  assert.deepEqual(await response.json(), revoked ? { error: "expired" } : { id })
  const [row] = await database`SELECT count(*)::int AS total FROM print_jobs WHERE submission=${submission}`
  assert.equal(row.total, 1)
}

async function checkRateLimit(id: string) {
  for (let attempt = 0; attempt < 31; attempt++) {
    const response = await fetch(origin + "/api/jobs", { method: "POST" })
    if (response.status === 429) {
      assert.equal((await response.json()).error, "rate")
      assert.equal((await fetch(`${origin}/api/jobs/${id}`)).status, 200)
      console.log("PASS submission throttling leaves job lookup available")
      return
    }
    assert.equal(response.status, 403)
  }
  assert.fail("Submission rate limit did not activate")
}

async function send(file: string, kind: string, deviceId = kind === "docx" ? west : east) {
  const select = (client: string) => browser("select", "#destination", targets.get(client)!)
  if (nativeSites.includes(deviceId)) {
    const mode = deviceId === "South" ? zh.color : zh.mono
    await text(`${deviceId} · ${mode}`)
    assert(evaluate("!!document.querySelector('output#destination')"))
  } else {
    select(kind === "docx" ? east : deviceId)
  }
  browser("upload", "#file", resolve(file))
  const summary = (pages: number) => zh.summary.replace("{pages}", String(pages)).replace("{copies}", "1")
  await until(() => evaluate(`!!document.querySelector('.xp-document canvas') && document.querySelector('.send').innerText.includes(${JSON.stringify(summary(kind === "pdf" ? 3 : 1))})`), "Preview failed")
  assert.equal(evaluate("!!document.querySelector('#copies')"), kind === "docx")
  if (kind === "pdf") {
    click(zh.custom)
    browser("fill", ".settings input[data-slot=input]", "2-4")
    await text(zh.bad_range)
    browser("fill", ".settings input[data-slot=input]", "1,3")
    click(zh.all)
    await until(() => evaluate("document.querySelector('.range-input').offsetHeight === 0"), "Custom page range did not collapse")
    click(zh.custom)
    assert.equal(evaluate("document.querySelector('.range-input input').value"), "1,3")
    click(zh.landscape)
    await text(summary(2))
  }
  if (kind === "docx") {
    const disabled = (name: string) => evaluate(`Array.from(document.querySelectorAll('.option input')).find(input=>input.labels[0].innerText===${JSON.stringify(name)}).disabled`)
    assert.equal(disabled(zh.color), true)
    assert.equal(disabled(zh.double), false)
    select(west)
    await until(() => !disabled(zh.color) && disabled(zh.double), "Capabilities not refreshed")
    click(zh.color)
    assert.equal(disabled(zh.double), true)
    click(zh.more_copies)
    click(zh.fewer_copies)
    assert.equal(evaluate("document.querySelector('#copies').value"), "1")
    click(zh.more_copies)
    assert.equal(evaluate("document.querySelector('#copies').value"), "2")
  }
  await until(() => evaluate("!!document.querySelector('cap-widget')?.shadowRoot"), "Missing Cap")
  assert(evaluate("document.querySelector('cap-widget').shadowRoot.querySelector('.captcha').getBoundingClientRect().width > 220"), "Verification control too narrow")
  browser("click", "cap-widget")
  await until(() => evaluate("!document.querySelector('.send button').disabled"), "Cap failed")
  checkLayout(nativeSites.includes(deviceId) ? `${kind}-${deviceId}` : kind)
  if (kind === "docx") {
    assert(evaluate("document.querySelector('.send button').getBoundingClientRect().bottom <= innerHeight"))
    browser("set", "media", "dark")
    await checkTheme("dark")
    await changeLanguage("en")
    assert.equal(evaluate("document.querySelector('#copies').value"), "2")
    assert.equal(evaluate("document.querySelector('#destination').value"), targets.get(west))
    assert(evaluate(`document.querySelector("cap-widget").token && !document.querySelector(".send button").disabled`))
    assert.equal(evaluate("getComputedStyle(document.querySelector('.xp-editor canvas')).backgroundColor"), "rgb(255, 255, 255)")
    checkLayout("docx-dark")
    await changeLanguage("zh")
    browser("set", "viewport", "360", "780")
    checkLayout("docx-mobile")
    assert(evaluate(`document.querySelector('label[for=margin]').getBoundingClientRect().height <= 24`))
    browser("set", "viewport", "1280", "800")
    browser("set", "media")
  }
  browser("click", ".send button")
  await until(() => evaluate("!!document.querySelector('.result strong')"), "Missing job number")
  const id = evaluate("document.querySelector('.result strong').innerText")
  assert.match(id, /^[A-F0-9]{16}$/)
  const [row] = await database`SELECT * FROM print_jobs WHERE id=${id}`
  assert.equal(row.device_id, deviceId)
  assert.equal(row.target, targets.get(deviceId))
  const pdf = await PDFDocument.load(await storage.file(row.object_key).arrayBuffer())
  assert.equal(pdf.getPageCount(), kind === "pdf" ? 2 : 1)
  assert.equal(row.settings.copies, kind === "docx" ? 2 : 1)
  assert.equal(row.settings.color, kind === "docx" || deviceId === "South")
  assert.equal(pdf.getPage(0).getWidth() > pdf.getPage(0).getHeight(), kind === "pdf")
  console.log(`PASS ${kind} → Cap → RustFS, ${pdf.getPageCount()} pages, ${id}`)
  return id as string
}

async function checkQueue(ids: string[]) {
  await publish(east, false)
  await publish(west, true)
  const claim = async (deviceId: string) => (await (await device("claim", { deviceId })).json()).job
  assert.equal(await claim("unregistered"), null)
  await database`UPDATE printers SET enabled=false WHERE device_id=${east}`
  assert.equal(await claim(east), null)
  await publish(east, false)
  assert.equal(await claim(east), null)
  await database`UPDATE printers SET enabled=true WHERE device_id=${east}`
  type Claim = { id: string; printer: string; url: string; sha256: string; lease: string }
  let parallel: Claim | undefined
  for (const [index, id] of ids.entries()) {
    const deviceId = index === 1 ? west : east
    const pending = () => claim(deviceId)
    const claims: Claim[] = index === 1 && parallel ? [parallel] : (await Promise.all([pending(), pending(), pending()])).filter(Boolean)
    assert.equal(claims.length, 1)
    let [job] = claims
    assert.equal(job.id, id)
    assert.equal(job.printer, "Office")
    if (!index) {
      parallel = await claim(west)
      assert.equal(parallel?.id, ids[1])
      assert.equal((await device("event", { deviceId: west, id, lease: job.lease, state: "printing" })).status, 409)
      assert.equal(await pending(), null)
    }
    const download = await fetch(job.url)
    assert(download.ok)
    assert.equal(new Bun.CryptoHasher("sha256").update(await download.arrayBuffer()).digest("hex"), job.sha256)
    const event = (state: string) => device("event", { id, lease: job.lease, state, deviceId })
    if (!index) {
      await database`UPDATE print_jobs SET deadline=now()-interval '1 second' WHERE id=${id}`
      assert.equal((await event("printing")).status, 409)
      await Bun.sleep(5200)
      const replacement = await pending()
      assert.equal(replacement.id, id)
      assert.notEqual(replacement.lease, job.lease)
      assert.equal((await event("renew")).status, 409)
      job = replacement
    }
    assert((await event("printing")).ok)
    assert.equal((await event("retry")).status, 409)
    assert.equal(await pending(), null)
    if (index === 1) {
      await database`UPDATE print_jobs SET lease_limit=now()+interval '0.1 second' WHERE id=${id}`
      assert((await event("renew")).ok)
      await Bun.sleep(5200)
      assert.equal((await database`SELECT state FROM print_jobs WHERE id=${id}`)[0].state, "review")
      assert.equal(await pending(), null)
      await checkAdminQueue(id, "review")
    }
    assert((await event("completed")).ok)
    assert((await event("completed")).ok)
  }
  console.log("PASS FIFO, exclusive claims, presigned downloads, stale lease, safe recovery and replay")
}

async function windowsPrint() {
  for (const client of clients) {
    const link = crypto.randomUUID()
    const mode = client.site === "South" ? "color" : "mono"
    await database`INSERT INTO access_codes (id, name, enabled, starts_at, printer_id, color_mode)
      VALUES (${link}, ${client.site + " lobby"}, true, now(), ${targets.get(client.site)!}, ${mode})`
    browser("open", `${origin}/#access=${link}`)
    waitAction(zh.choose)
    const id = await send(resolve(folder, "pages.pdf"), "pdf", client.site)
    await printed()
    const [job] = await database`SELECT state,printer,device_id,access FROM print_jobs WHERE id=${id}`
    assert.equal(job.access, link)
    assert.equal(job.state, "completed")
    assert.equal(job.device_id, client.site)
    await client.ui.receipt(client.site, id)
    assert(await Bun.file(client.output).exists())
    if (client === clients[0]) assert.equal(await Bun.file(clients[1].output).exists(), false)
    const result = new Database(client.sqlite, { readonly: true })
    try {
      assert.deepEqual(result.query("SELECT language, theme FROM preferences").all(),
        client.site === "North" ? [{ language: "zh", theme: "dark" }] : [])
      assert.deepEqual(result.query("SELECT job, printer, receipt FROM outbox").all(), [
        { job: id, printer: job.printer, receipt: "accepted" }
      ])
    } finally {
      result.close()
    }
  }
  const { output: path, sqlite, profile } = clients[0]
  await stopClients()
  const [job] = await database`SELECT id, printer FROM print_jobs WHERE device_id=${profile.X_PRINTER_DEVICE_ID}`
  const id = job.id
  const pdf = await PDFDocument.load(await Bun.file(path).arrayBuffer())
  assert.equal(pdf.getPageCount(), 2)
  assert(pdf.getPages().every(page => page.getWidth() > page.getHeight()))
  const local = new Database(sqlite)
  try {
    assert.deepEqual(local.query("SELECT job, printer, receipt FROM outbox").all(), [
      { job: id, printer: job.printer, receipt: "accepted" }
    ])
    local.run("UPDATE outbox SET receipt = NULL WHERE job = ?", [id])
  } finally {
    local.close()
  }
  const duplicate = resolve(folder, `${unique}-duplicate.pdf`)
  const replay = Bun.spawn([nativeExecutable, "--headless", "--once", "--virtual-printer"], {
    env: { ...profile, X_PRINTER_OUTPUT: duplicate }, stdout: "inherit", stderr: "inherit"
  })
  assert.equal(await replay.exited, 0)
  assert.equal(await Bun.file(duplicate).exists(), false)
  const recovered = new Database(sqlite, { readonly: true })
  try {
    assert.deepEqual(recovered.query("SELECT receipt FROM outbox").all(), [{ receipt: "accepted" }])
  } finally {
    recovered.close()
  }
  const restarted = launch("North", "en")
  clients.push(restarted)
  await restarted.ui.connect(restarted.site, true)
  await stopClients()
  click(zh.another)
  waitAction(zh.choose)
  browser("upload", "#file", path)
  click(zh.landscape)
  for (const fraction of [0.40, 0.60]) {
    await until(() => evaluate(`(() => {
      const canvas = document.querySelector('.xp-paper canvas')
      if (!canvas) return false
      const context = canvas.getContext('2d')
      const pixel = x => context.getImageData(canvas.width * x, canvas.height * .51, 1, 1).data[0]
      return pixel(${fraction}) < 80 && pixel(.5) > 200 && pixel(${1 - fraction}) > 200
    })()`), `Unexpected Windows page at ${fraction}`)
    if (fraction < .5) browser("click", `button[aria-label="${zh.doc_next}"]`)
  }
  browser("screenshot", resolve(folder, "windows-output.png"))
  click(zh.track)
  waitAction(zh.check)
  console.log(`PASS two concurrent MyGo clients, Windows routing, recovery and output → ${path}`)
}

await admin`CREATE DATABASE ${admin(unique)}`
const server = Bun.spawn([process.execPath, "server.ts"], { env, stdout: "inherit", stderr: "inherit" })
try {
  await makeFiles()
  for (let tries = 0; tries < 50; tries++) {
    if (await fetch(`${origin}/api/health`).then(response => response.ok).catch(() => false)) break
    await Bun.sleep(250)
  }
  const url = await signIn()
  const access = new URL(url).hash.slice(8)
  await checkAccessWindow(access)
  await checkPrintPolicy()
  browser("open", origin)
  waitAction(zh.enter)
  browser("fill", "#link", url)
  browser("press", "Enter")
  waitAction(zh.choose)
  assert.equal(evaluate("location.hash"), "")
  checkLayout("upload")
  assert(!evaluate("!!document.querySelector('.setting, .send')"), "Print options appeared before document selection")
  browser("set", "viewport", "360", "780")
  checkLayout("upload-mobile")
  browser("set", "viewport", "1280", "800")
  browser("upload", "#file", resolve("public/app-icon.png"))
  waitAction(zh.replace)
  click(zh.remove_file)
  waitAction(zh.choose)
  const BunSocket = WebSocket as typeof WebSocket & (new (url: string, options: Bun.WebSocketOptions) => WebSocket)
  const socket = new BunSocket(`${origin.replace("http:", "ws:")}/api/device/ws`, {
    headers: { Authorization: `Bearer ${env.DEVICE_TOKEN}` }
  })
  let wakes = 0
  socket.onmessage = message => { if (message.data === "wake") wakes++ }
  await until(() => wakes > 0, "Missing WS connection")
  const ids = [await send(resolve(folder, "pages.pdf"), "pdf")]
  assert(wakes >= 2, "No WebSocket notification after submission")
  await checkReplay(access, ids[0], false)
  socket.close()
  for (const [path, kind] of [[resolve(folder, "test.docx"), "docx"], [resolve("public/app-icon.png"), "image"]]) {
    click(zh.another)
    waitAction(zh.choose)
    if (kind === "image") browser("set", "viewport", "390", "844")
    ids.push(await send(path, kind))
  }
  await checkAdminQueue(ids[2])
  await checkQueue(ids)
  await printed()
  checkLayout("completed")
  if (native) await windowsPrint()
  browser("fill", ".query input", ids[0])
  click(zh.check)
  await text(ids[0])
  await changeLanguage("en")
  await text(en.completed)
  checkLayout("completed-en")
  browser("open", url)
  waitAction(en.choose)
  browser("upload", "#file", resolve(folder, "test.docx"))
  await until(() => evaluate("!!document.querySelector('.xp-document canvas')"), "Missing English preview")
  checkLayout("docx-en-mobile")
  browser("set", "viewport", "320", "640")
  checkLayout("docx-en-small")
  browser("set", "viewport", "1024", "720")
  checkLayout("docx-en")
  browser("set", "viewport", "390", "844")
  await database`UPDATE access_codes SET enabled=false WHERE id=${access}`
  await text(en.expired)
  checkLayout("expired")
  assert.equal(evaluate("!!document.querySelector('#file')"), false)
  await checkReplay(access, ids[0], true)
  await checkRateLimit(ids[0])
  await checkTouch()
  console.log("PASS admin access, QR revocation, job lookup, polling, language and mobile layout")
} catch (error) {
  try { shot("failure") } catch {}
  throw error
} finally {
  await stopClients().catch(error => console.error(error))
  try { browser("close") } catch {}
  server.kill()
  await server.exited
  try {
    for (const row of await database`SELECT object_key FROM print_jobs`) await storage.file(row.object_key).delete()
  } finally {
    await database.end()
    await admin`DROP DATABASE ${admin(unique)} WITH (FORCE)`
    await admin.end()
  }
}
