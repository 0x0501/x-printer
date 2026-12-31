import assert from "node:assert/strict"
import { mkdir, readdir, rm, rmdir } from "node:fs/promises"
import { networkInterfaces } from "node:os"
import { resolve } from "node:path"
import { Database } from "bun:sqlite"
import {
  Document,
  Footer,
  Header,
  HeadingLevel,
  ImageRun,
  Packer,
  PageBreak,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun
} from "docx"
import { PDFDict, PDFDocument, PDFName, PDFRawStream, decodePDFRawStream } from "pdf-lib"
import postgres from "postgres"
import type { Access, JobHistory, JobRecord, StoredFile } from "@x-printer/shared"
import en from "@/web/messages/en.json"
import { buildDesktop, desktop, folder, nativeExecutable } from "@/web/e2e/desktop"
import { checkExternalPrinting } from "@/web/e2e/external"
import { databaseUrl } from "@/api/db"
import { bucket as storage, storageEndpoint } from "@/api/storage"
import { fontTables, type FontInfo } from "@x-printer/shared/trueType"
import { fontCatalogue } from "@x-printer/api/fonts"

const windowsQueues = process.argv.includes("--native")
const duplexOnly = process.argv.includes("--duplex")
const externalOnly = process.argv.includes("--external")
const storageOnly = process.argv.includes("--storage")
const devicesOnly = process.argv.includes("--devices")
const setupOnly = process.argv.includes("--setup") || externalOnly || devicesOnly || storageOnly
await mkdir(folder, { recursive: true })
const unique = `xp_test_${crypto.randomUUID().replaceAll("-", "")}`
const downloadFolder = resolve(folder, unique)
const downloadName = "Quarterly café report.pdf"
if (storageOnly) await mkdir(downloadFolder)
const dbUrl = new URL(databaseUrl)
const endpoint = new URL(storageEndpoint)
for (const host of [dbUrl.hostname, endpoint.hostname])
  assert(["127.0.0.1", "localhost"].includes(host), "Use the local development services")
const admin = postgres(dbUrl.href, { max: 1 })
dbUrl.pathname = `/${unique}`
const database = postgres(dbUrl.href)
const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() })
const origin = probe.url.origin
await probe.stop(true)
const credentials = { username: "Tester", password: crypto.randomUUID() }
const env = {
  ...process.env,
  APP_URL: origin,
  DATABASE_PASSWORD: "",
  DATABASE_URL: dbUrl.href,
  S3_PUBLIC_ENDPOINT: endpoint.origin,
  BETTER_AUTH_SECRET: crypto.randomUUID(),
  AGENT_BROWSER_SESSION: unique,
  ...(storageOnly && { AGENT_BROWSER_DOWNLOAD_PATH: downloadFolder }),
  BEHIND_CADDY: "false"
}
if (externalOnly || (!setupOnly && !process.argv.includes("--editor"))) await buildDesktop()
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
  const ref = Object.keys(refs).find(
    key => refs[key].name === text && ["link", "button", "radio", "menuitem", "menuitemradio"].includes(refs[key].role)
  )
  assert(ref, `Missing control ${text}`)
  browser("click", `@${ref}`)
}
const shot = (name: string) => browser("screenshot", "--full", resolve(folder, `${name}.png`))
const waitAction = (label: string) => browser("wait", `[data-slot=button][aria-label="${label}"]`)
function chooseOption(trigger: string, value: string) {
  browser("click", trigger)
  const option = `[role=listbox] [role=option][data-value="${value}"]`
  browser("wait", option)
  const expected = evaluate(`document.querySelector('${option}').innerText.trim()`)
  browser("click", option)
  assert.equal(evaluate(`document.querySelector('${trigger}').innerText.trim()`), expected)
}

function radioState(label: string, state: "checked" | "disabled") {
  return evaluate(`Array.from(document.querySelectorAll('.option [role=radio]'))
    .find(item => item.labels[0].innerText.trim() === ${JSON.stringify(label)})?.${state === "checked" ? "ariaChecked === 'true'" : "disabled"}`)
}

function checkLayout(name: string) {
  evaluate(`Promise.allSettled(document.getAnimations()
    .filter(animation => animation.effect.getTiming().iterations !== Infinity)
    .map(animation => animation.finished)).then(() => true)`)
  assert(evaluate("document.documentElement.scrollWidth <= innerWidth"), `${name} overflows horizontally`)
  assert(
    evaluate(`(() => {
    const panel = document.querySelector('.settings[data-slot=sheet-content]')
    if (!panel || innerWidth <= 840) return true
    const rect = panel.getBoundingClientRect()
    const preview = document.querySelector('.upload').getBoundingClientRect()
    return rect.left === preview.right && rect.top === preview.top && rect.bottom <= innerHeight
  })()`),
    `${name} has a misplaced print sidebar`
  )
  assert(
    evaluate(`(() => {
    const mark = document.querySelector('.brand img')
    const style = getComputedStyle(mark)
    const trigger = document.querySelector('.admin-trigger')
    const inset = trigger ? (innerWidth <= 680 ? 64 : 56) : (innerWidth <= 352 ? 12 : 16)
    return mark.src.endsWith('/brand-mark.svg') && mark.naturalWidth > 0 && mark.width === 20 && mark.height === 20
      && mark.getBoundingClientRect().left === inset
      && style.boxShadow === 'none' && style.borderWidth === '0px'
  })()`),
    `${name} has an incorrect brand mark or inset`
  )
  assert.equal(evaluate("document.querySelector('.topbar').offsetHeight"), 48, "Top navigation must fit in one row")
  assert(!evaluate(`!!document.querySelector('.topbar a[href^="/admin"]')`), "Public header links to admin")
  assert(
    evaluate(`(() => {
    const active = document.querySelector('.topbar nav a.active')
    const line = document.querySelector('.tab-indicator').getBoundingClientRect()
    if (!active) return !line.width
    const tab = active.getBoundingClientRect()
    return line.height === 2 && Math.abs(line.left - tab.left - 8) < 1 && Math.abs(tab.right - line.right - 8) < 1
  })()`),
    `${name} has a misplaced active tab indicator`
  )
  assert(
    evaluate(`Array.from(document.querySelectorAll('.topbar nav a')).every(link => {
    const text = document.createRange()
    text.selectNodeContents(link)
    return text.getBoundingClientRect().height <= parseFloat(getComputedStyle(link).lineHeight) + 2
      && link.getBoundingClientRect().right <= document.querySelector('.tools').getBoundingClientRect().left
  })`),
    `${name} has a crowded header`
  )
  assert.equal(evaluate("document.title"), "X Printer")
  assert(
    evaluate(`(() => {
    const sidebar = document.querySelector('.admin-nav')
    if (!document.querySelector('.admin')) return true
    const trigger = document.querySelector('.admin-trigger')
    if (innerWidth <= 1080) return !!trigger && !document.querySelector('aside.admin-nav')
      && !document.querySelector('.topbar nav').offsetWidth && !!document.querySelector('.brand span').offsetWidth
    if (trigger || !sidebar) return false
    const brandLeft = document.querySelector('.brand span').getBoundingClientRect().left
    const aligned = Array.from(sidebar.querySelectorAll('nav a, button')).every(item => {
      const label = document.createRange()
      label.selectNodeContents(item)
      label.setStartAfter(item.querySelector('svg'))
      return Math.abs(label.getBoundingClientRect().left - brandLeft) < 1
    })
    return aligned && getComputedStyle(sidebar).paddingBottom === '8px'
      && document.querySelector('.brand').getBoundingClientRect().right === sidebar.getBoundingClientRect().right
  })()`),
    `${name} has a misaligned sidebar`
  )
  assert(
    evaluate(`Array.from(document.querySelectorAll('.admin-nav a')).every(link =>
    link.offsetHeight <= parseFloat(getComputedStyle(link).minHeight) && link.scrollWidth <= link.offsetWidth
  )`),
    `${name} has a wrapped or clipped navigation label`
  )
  assert.deepEqual(
    evaluate(`Array.from(document.querySelectorAll('button, a[data-slot="button"]'))
    .filter(node => node.getClientRects().length)
    .flatMap(node => {
      const style = getComputedStyle(node)
      const label = node.getAttribute("aria-label") || node.labels?.[0]?.innerText
      const { offsetWidth: width, offsetHeight: height } = node
      const caption = node.dataset.size === "sm" && node.querySelector("span")?.offsetWidth
      const mobile = innerWidth <= 680
      const target = mobile ? 44 : 32
      const minimum = 32
      if (node.matches('[role=tab]')) {
        const title = node.innerText.trim()
        return title && width >= target && height >= target && node.scrollWidth <= width && node.scrollHeight <= height
          ? [] : [{ title, width, height }]
      }
      if (node.matches('[role=radio], [role=checkbox]')) {
        return label && width === 16 && height === 16 && node.labels[0].offsetHeight >= target ? [] : [{ label, width, height }]
      }
      if (node.matches('[role=combobox], [data-slot=date-trigger]')) {
        const inset = getComputedStyle(node, "::after")
        const hit = !mobile || height - parseFloat(inset.top) - parseFloat(inset.bottom) - 2 >= target
        return label && width >= target && height === (mobile ? 40 : 36) && hit && node.querySelector('svg') && style.borderRadius === '6px'
          ? [] : [{ label, width, height }]
      }
      if (node.closest('[data-slot=calendar]')) {
        return label && width >= 32 && height >= 32 ? [] : [{ label, width, height }]
      }
      const sized = caption
        ? width > height && height === minimum && node.innerText.trim() === label && node.querySelector("svg") && node.scrollWidth <= width
          && style.paddingInlineStart === "10px" && style.paddingInlineEnd === style.paddingInlineStart
          && style.columnGap === "6px" && style.paddingBlockStart === "0px"
        : width === height && height >= minimum
      const after = getComputedStyle(node, "::after")
      const hit = height >= target || (after.content !== "none" && height - parseFloat(after.top) - parseFloat(after.bottom) >= target
        && width - parseFloat(after.left) - parseFloat(after.right) >= target)
      const stable = style.scale === "none" && style.transform === "none"
        && (style.transitionDuration === "0s" || !/(^|, )(all|transform|scale|translate)(,|$)/.test(style.transitionProperty))
      return label && sized && hit && stable && style.borderRadius === "6px"
        ? [] : [{ label, width, height, padding: style.padding, gap: style.columnGap, hit, stable }]
    })`),
    [],
    `${name} has unlabeled or inconsistent controls`
  )
  assert(
    evaluate(`Array.from(document.querySelectorAll('.entry,.desk,.admin-content,.preview,.xp-paper canvas,.result,.receipt-title,.error,.range-input,.stages svg'))
    .every(node => getComputedStyle(node).animationName === 'none' && getComputedStyle(node).transitionDuration === '0s')`),
    `${name} animates working content`
  )
  shot(name)
}

async function checkTheme(mode: "light" | "dark") {
  await until(
    () => evaluate("getComputedStyle(document.documentElement).colorScheme") === mode,
    `Missing ${mode} appearance`
  )
  assert.equal(
    evaluate("getComputedStyle(document.querySelector('.topbar')).backgroundColor"),
    mode === "dark" ? "rgb(17, 17, 17)" : "rgb(255, 255, 255)"
  )
  assert.equal(
    evaluate("getComputedStyle(document.body).color"),
    mode === "dark" ? "rgb(237, 237, 237)" : "rgb(23, 23, 23)"
  )
}
function themeButtons() {
  const button = (current: string, next: string) =>
    `.tools button[aria-label="${en.theme.replace("{current}", current).replace("{next}", next)}"]`
  return {
    system: button(en.theme_system, en.theme_light),
    light: button(en.theme_light, en.theme_dark),
    dark: button(en.theme_dark, en.theme_system)
  }
}
async function checkPreferences() {
  const theme = themeButtons()
  browser("set", "media", "dark")
  await checkTheme("dark")
  browser("wait", `${theme.system}:not([aria-haspopup]) .lucide-sun-moon`)
  checkLayout("home-auto-dark")
  browser("click", theme.system)
  await checkTheme("light")
  browser("set", "media", "light")
  browser("set", "media", "dark")
  await checkTheme("light")
  browser("wait", `${theme.light} .lucide-sun`)
  browser("focus", theme.light)
  browser("press", "Enter")
  browser("wait", `${theme.dark} .lucide-moon`)
  await checkTheme("dark")
  browser("set", "media", "light")
  browser("reload")
  browser("wait", theme.dark)
  await checkTheme("dark")
  browser("click", theme.dark)
  browser("wait", theme.system)
  await checkTheme("light")
  browser("set", "media", "dark")
  await checkTheme("dark")
  browser("set", "media", "light")
  await checkTheme("light")
  browser("set", "media")
  browser("fill", "#link", "Draft")
  browser("click", theme.system)
  assert.equal(evaluate("document.querySelector('#link').value"), "Draft")
  browser("click", theme.light)
  browser("click", theme.dark)
  browser("fill", "#link", "")
  console.log("PASS theme cycle, reload, live system changes, keyboard and draft persistence")
}

function checkTabSwitch(back = false) {
  const result = evaluate(`(async () => {
    const indicator = document.querySelector('.tab-indicator')
    const target = document.querySelector('.topbar nav a:not(.active)')
    const center = element => {
      const rect = element.getBoundingClientRect()
      return rect.left + rect.width / 2
    }
    const start = center(indicator)
    const end = center(target)
    const samples = []
    ${back ? "history.back()" : "target.click()"}
    for (let frame = 0; frame < 120; frame++) {
      await new Promise(requestAnimationFrame)
      samples.push(center(indicator))
      if (target.classList.contains('active') && !indicator.getAnimations().length) break
    }
    return {
      active: target.getAttribute('aria-current'), distance: Math.abs(center(indicator) - end),
      moved: samples.some(point => (point - start) * (point - end) < -1),
      reduced: matchMedia('(prefers-reduced-motion: reduce)').matches
    }
  })()`)
  assert.equal(result.active, "page")
  assert(result.distance < 1, "Underline missed its destination")
  assert.equal(result.moved, !result.reduced, "Unexpected tab indicator motion")
}

async function checkFeedback() {
  const action = ".link-input button"
  const background = () => evaluate(`getComputedStyle(document.querySelector('${action}')).backgroundColor`)
  const normal = background()
  browser("hover", action)
  await until(
    () => evaluate(`document.querySelector('[role=tooltip]')?.textContent === ${JSON.stringify(en.enter)}`),
    "Missing action tooltip"
  )
  assert.notEqual(background(), normal)
  browser("focus", "#link")
  browser("press", "Tab")
  assert(evaluate(`document.querySelector('${action}').matches(':focus-visible')`), "Missing keyboard focus")
  browser("set", "media", "reduced-motion")
  assert(evaluate("matchMedia('(prefers-reduced-motion: reduce)').matches"))
  assert(
    evaluate(`getComputedStyle(document.querySelector('${action}')).transitionProperty.includes('background-color')`)
  )
  checkTabSwitch()
  checkTabSwitch(true)
  browser("set", "media")
  browser("hover", ".brand")
  browser("press", "Escape")
}

async function verifyForm(touch = false) {
  await until(() => evaluate("!!document.querySelector('cap-widget')?.shadowRoot"), "Missing Cap")
  const disabled = "document.querySelector('button[type=submit]').disabled"
  assert(evaluate(disabled), "Submit must wait for Cap")
  browser(touch ? "tap" : "click", "cap-widget")
  await until(() => !evaluate(disabled), "Verification did not enable submission")
  return evaluate("document.querySelector('cap-widget').token") as string
}

async function checkFirstRender() {
  const home = await fetch(origin).then(response => response.text())
  assert.match(home, /<html [^>]*lang="en"/)
  assert(home.includes(`<h1>${en.begin}</h1>`))
  assert.match(home, /<input [^>]*id="link"/)
  assert.doesNotMatch(home, /<script [^>]*src="\/api\/cap\/widget\.js"/)
  assert.doesNotMatch(home, /<link [^>]*href="\/assets\/workspace-/)
  const response = await fetch(`${origin}/jobs?id=9999999999999999`, { redirect: "error" })
  const jobs = await response.text()
  assert(jobs.includes(`<h1>${en.track}</h1>`))
  assert.match(jobs, /<input [^>]*value="9999999999999999"/)
  assert.match(jobs, /<script [^>]*src="\/api\/cap\/widget\.js"/)
  console.log("PASS server-rendered entry forms and deferred print resources")
}

async function checkSetup() {
  const status = async () => (await fetch(`${origin}/api/setup`)).json()
  assert.deepEqual(await status(), { initialized: false })
  const [{ setup_code: code }] = await database`SELECT setup_code FROM installation`
  assert(code)
  browser("open", origin + "/admin")
  await text(en.setup_title)
  assert.equal(evaluate("location.pathname"), "/setup")
  checkLayout("setup")
  browser("set", "viewport", "360", "780")
  await text(en.setup_title)
  checkLayout("setup-mobile")
  browser("set", "viewport", "1280", "800")
  browser("fill", "input[name=code]", crypto.randomUUID())
  browser("fill", "input[name=username]", credentials.username)
  browser("fill", "input[name=password]", credentials.password)
  browser("fill", "input[name=confirmation]", "different")
  click(en.setup_create)
  await text(en.password_mismatch)
  browser("fill", "input[name=confirmation]", credentials.password)
  click(en.setup_create)
  await text(en.setup_code_invalid)
  assert.deepEqual(await status(), { initialized: false })
  browser("fill", "input[name=code]", code)
  click(en.setup_create)
  await text(en.signin)
  assert.deepEqual(await status(), { initialized: true })
  assert.equal((await database`SELECT setup_code FROM installation`)[0].setup_code, null)
  const replay = await fetch(`${origin}/api/setup`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ code, ...credentials, password: crypto.randomUUID() })
  })
  assert.equal(replay.status, 409)
  browser("open", origin + "/setup")
  await text(en.signin)
  assert.equal(evaluate("location.pathname"), "/admin")
  console.log("PASS one-time setup, invalid code, password confirmation and admin redirects")
}

async function submitLogin(touch = false, password: string = credentials.password) {
  browser("fill", "input[name=username]", credentials.username)
  browser("fill", "input[name=password]", password)
  await verifyForm(touch)
  browser(touch ? "tap" : "click", "button[type=submit]")
}

async function lookupJob(id: string) {
  browser("wait", ".query input[name=job]")
  assert.equal(evaluate(`document.querySelector(".query input[name=job]").value`), id)
  const token = await verifyForm()
  browser("click", ".query button[type=submit]")
  await until(() => evaluate("document.querySelector('.result strong')?.innerText") === id, "Job lookup failed")
  return token
}

async function checkTouch() {
  browser("set", "device", "iPhone 14")
  browser("open", origin + "/admin")
  await text(en.signin)
  assert(evaluate(`navigator.maxTouchPoints > 0 && matchMedia("(pointer: coarse)").matches`), "Missing touch emulation")
  await submitLogin(true)
  browser("wait", ".code-row img")
  checkLayout("admin-touch")
  assert(
    evaluate(`(() => {
    const brand = document.querySelector('.brand')
    const mark = brand.querySelector('img').getBoundingClientRect()
    return [-21, 21].every(offset => document.elementFromPoint(mark.left + mark.width / 2 + offset, mark.top + mark.height / 2)?.closest('a') === brand)
  })()`),
    "Mobile brand link has a dead edge"
  )
  const theme = themeButtons()
  for (const selector of [".admin-trigger", ".admin-title button", codeMenu, theme.system]) {
    assert(
      evaluate(`(() => {
      const button = document.querySelector('${selector}')
      const rect = button.getBoundingClientRect()
      const centerX = rect.left + rect.width / 2
      const centerY = rect.top + rect.height / 2
      return [[0, -21], [0, 21], [-21, 0], [21, 0]].every(([dx, dy]) =>
        document.elementFromPoint(centerX + dx, centerY + dy)?.closest('button') === button)
    })()`),
      "Mobile button has a dead edge: " + selector
    )
  }
  browser("tap", theme.system)
  await checkTheme("light")
  browser("tap", theme.light)
  await checkTheme("dark")
  browser("tap", theme.dark)
  browser("wait", theme.system)
  browser("tap", codeMenu)
  browser("wait", "[role=menu]")
  checkLayout("admin-menu-touch")
  browser("tap", ".admin-title h1")
  await menuClosed()
  browser("tap", ".admin-title button")
  browser("wait", ".code-form")
  checkLayout("admin-form-touch")
  browser("tap", "#colorMode")
  browser("wait", "[role=listbox]")
  browser("tap", "[role=option][data-value=mono]")
  assert.equal(evaluate("document.querySelector('#colorMode').innerText"), en.mode_mono)
  browser("tap", "#startsAt")
  browser("wait", "[data-slot=popover-content] [role=grid]")
  checkLayout("admin-date-touch")
  browser("tap", `[data-slot=popover-content] [aria-label="${en.step_done}"]`)
  browser("tap", "[data-slot=dialog-close]")
  await until(() => evaluate("!document.querySelector('[role=dialog]')"), "Touch close failed")
  await checkStationDeletion()
  await checkHistory()
  console.log("PASS touch emulation, button hit targets, menu and dialog")
}
function openAdminMenu() {
  if (!evaluate("!!document.querySelector('.admin-trigger')")) return false
  browser("click", ".admin-trigger")
  browser("wait", ".admin-drawer[data-open]")
  assert.deepEqual(
    evaluate(
      `Array.from(document.querySelectorAll('.admin-drawer [aria-current="page"]'), link => link.dataset.section)`
    ),
    [evaluate("new URLSearchParams(location.search).get('section') || 'codes'")]
  )
  return true
}
function section(name: string) {
  const mobile = openAdminMenu()
  browser("click", `[data-section=${name}]`)
  assert.equal(evaluate("new URLSearchParams(location.search).get('section') || 'codes'"), name)
  if (mobile) assert(!evaluate("!!document.querySelector('.admin-drawer[data-open]')"))
  else
    assert.deepEqual(
      evaluate(
        `Array.from(document.querySelectorAll('.admin-nav a[aria-current="page"]'), link => link.dataset.section)`
      ),
      [name]
    )
}
function signOut() {
  openAdminMenu()
  click(en.signout)
}
async function until(condition: () => unknown, message: string, attempts = 60) {
  for (let tries = 0; tries < attempts; tries++) {
    if (condition()) return
    await Bun.sleep(200)
  }
  throw new Error(`${message}\n${evaluate("document.body.innerText")}\n${JSON.stringify(browser("errors").errors)}`)
}
const text = (value: string, attempts?: number) =>
  until(() => evaluate(`document.body.innerText.includes(${JSON.stringify(value)})`), value, attempts)
const menuClosed = () => until(() => evaluate("!document.querySelector('[role=menu]')"), "Menu did not close")
const codeMenu = ".code-row:first-child [aria-haspopup=menu]"
function openMenu(trigger: string, labels: string[]) {
  browser("click", trigger)
  browser("wait", "[role=menu][data-state=open]")
  assert.deepEqual(
    evaluate(`Array.from(document.querySelectorAll('[role=menuitem]'), item =>
    item.querySelector("svg") && item.offsetHeight >= (innerWidth <= 680 ? 44 : 32) && item.innerText.trim())`),
    labels
  )
  assert(
    evaluate(`(() => {
    const { left, right, top, bottom } = document.querySelector('[role=menu]').getBoundingClientRect()
    return left >= 0 && right <= innerWidth && top >= 0 && bottom <= innerHeight
  })()`),
    "Menu outside viewport"
  )
}
const openCodeMenu = (action = en.disable) =>
  openMenu(codeMenu, [en.open, en.copy_link, en.download, en.edit, action, en.delete_code])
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
const printed = () =>
  until(
    () => evaluate("document.querySelector('.result')?.dataset.state === 'completed'"),
    "Job completion was not shown"
  )
const tokens = new Map<string, string>()
const device = async (
  method: string,
  data: { deviceId: string } & Record<string, unknown>,
  token = tokens.get(data.deviceId)
) =>
  fetch(`${origin}/api/device/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(data)
  })

function socketFor(token: string) {
  const BunSocket = WebSocket as typeof WebSocket & (new (url: string, options: Bun.WebSocketOptions) => WebSocket)
  return new BunSocket(`${origin.replace("http:", "ws:")}/api/device/ws`, {
    headers: { Authorization: `Bearer ${token}` }
  })
}

const east = unique + "_east"
const west = unique + "_west"
const stationIds = new Map<string, string>()
const stationId = (client: string) => stationIds.get(client)!
const stationLabel = (client: string) =>
  client === east ? "East desk" : client === west ? "West desk" : `${client} station`
const stationRow = (client: string) => `[data-station="${stationId(client)}"]`
function stationAction(client: string, label: string) {
  browser("click", `${stationRow(client)} [aria-haspopup=menu]`)
  browser("wait", "[role=menu][data-state=open]")
  click(label)
}
const simulatorName = "X Printer Simulator"
const requestClaim = (deviceId: string, token?: string) =>
  device("claim", { deviceId, printers: [simulatorName] }, token)
const drivers = (color: boolean) => [{ name: simulatorName, color, duplex: !color }]
const publish = (deviceId: string, color: boolean) =>
  device("heartbeat", { deviceId, enabled: true, printers: drivers(color) })
const targets = new Map<string, string>()
const nativeSites = ["North", "South"]
const stationFolder = (site: string) => resolve(folder, unique, site)
const simulationOutput = (site: string, id: string) => resolve(stationFolder(site), "output", `${id}.pdf`)

function readStationDatabase(path: string) {
  if (process.platform !== "darwin") return new Database(path, { readonly: true })
  // macOS SQLite needs to recreate the WAL sidecars after a headless worker exits.
  const database = new Database(path, { readwrite: true, create: false })
  database.run("PRAGMA query_only=ON")
  return database
}

async function verifySimulation(site: string, id: string) {
  const [row] =
    await database`SELECT state, finished_at, printer, device_id, sha256, lease FROM print_jobs WHERE id=${id}`
  assert.equal(row.state, "completed")
  assert(row.finished_at)
  assert.equal(row.device_id, stationId(site))
  assert.equal(row.printer, simulatorName)
  const pdf = await Bun.file(simulationOutput(site, id)).arrayBuffer()
  assert.equal(new Bun.CryptoHasher("sha256").update(pdf).digest("hex"), row.sha256)
  const outbox = readStationDatabase(resolve(stationFolder(site), "queue.sqlite3"))
  try {
    const receipts = outbox.query("SELECT printer, lease, receipt FROM outbox WHERE job=? ORDER BY rowid DESC").all(id)
    assert(receipts.length > 0)
    assert.deepEqual(receipts[0], { printer: simulatorName, lease: row.lease, receipt: "accepted" })
  } finally {
    outbox.close()
  }
  return row.lease as string
}

async function waitForJobState(id: string, state: string) {
  for (let tries = 0; tries < 100; tries++) {
    const [row] = await database`SELECT state FROM print_jobs WHERE id=${id}`
    if (row?.state === state) return
    await Bun.sleep(100)
  }
  const [row] = await database`SELECT state FROM print_jobs WHERE id=${id}`
  throw new Error(`Job ${id} did not reach ${state}, current state is ${row?.state}`)
}

async function startSimulator(site: string, id: string, address = origin, behavior = "", once = true) {
  const release = behavior === "hold" ? resolve(stationFolder(site), `${id}.release`) : undefined
  if (release) await rm(release, { force: true })
  const child = Bun.spawn([nativeExecutable, "--simulate", "--headless", ...(once ? ["--once"] : [])], {
    env: {
      ...env,
      X_PRINTER_URL: address,
      X_PRINTER_DEVICE_ID: site,
      X_PRINTER_DEVICE_TOKEN: tokens.get(site)!,
      X_PRINTER_DB: resolve(stationFolder(site), "queue.sqlite3"),
      X_PRINTER_SIMULATOR_PROFILE: site === east ? "mono-duplex" : site === west ? "color-simplex" : "office",
      ...(behavior ? { X_PRINTER_SIMULATOR_BEHAVIOR: behavior } : {}),
      ...(release ? { X_PRINTER_SIMULATOR_RELEASE: release } : {})
    },
    stdout: "inherit",
    stderr: "inherit"
  })
  return { child, release }
}

async function printNext(site: string, id: string, address = origin) {
  const { child } = await startSimulator(site, id, address)
  assert.equal(await child.exited, 0)
  const lease = await verifySimulation(site, id)
  if (site === east || site === west) assert((await publish(site, site === west)).ok)
  return lease
}

async function checkPrinterFaults(access: string) {
  browser("open", `${origin}/#access=${access}`)
  waitAction(en.choose)
  const held = await send(resolve(folder, "pages.pdf"), "pdf", east, "stalled")
  const heldRun = await startSimulator(east, held, origin, "hold")
  await waitForJobState(held, "printing")
  assert(heldRun.release)
  await Bun.write(heldRun.release, "")
  assert.equal(await heldRun.child.exited, 0)
  await verifySimulation(east, held)
  await printed()
  assert.equal(evaluate(`localStorage.getItem("job-submission:${held}")`), null)
  assert((await publish(east, false)).ok)

  click(en.another)
  waitAction(en.choose)
  const failed = await send(resolve(folder, "pages.pdf"), "pdf", east, "quota")
  const failedRun = await startSimulator(east, failed, origin, "fault")
  assert.notEqual(await failedRun.child.exited, 0)
  await waitForJobState(failed, "review")
  assert.equal(await Bun.file(simulationOutput(east, failed)).exists(), false)
  const [review] = await database`SELECT lease FROM print_jobs WHERE id=${failed}`
  const outbox = readStationDatabase(resolve(stationFolder(east), "queue.sqlite3"))
  try {
    const receipts = outbox
      .query("SELECT printer, lease, receipt FROM outbox WHERE job=? ORDER BY rowid DESC")
      .all(failed)
    assert(receipts.length > 0)
    assert.deepEqual(receipts[0], { printer: simulatorName, lease: review.lease, receipt: "accepted" })
  } finally {
    outbox.close()
  }
  await text(en.review)
  click(en.retry)
  await text(en.review_requeue)
  browser("click", `[role=dialog] [aria-label="${en.retry}"]`)
  await waitForJobState(failed, "queued")
  const [decision] =
    await database`SELECT state, source FROM job_events WHERE job_id=${failed} ORDER BY seq DESC LIMIT 1`
  assert.deepEqual(decision, { state: "queued", source: "owner" })
  await printNext(east, failed)
  await printed()
  assert.equal(evaluate(`sessionStorage.getItem("job-submission:${failed}")`), null)
  console.log("PASS goprint held job, printer fault, review state, SQLite outbox receipt and sender retry")
}

function launch(site: string, language = site === "South" ? "en" : "zh") {
  const ui = desktop(`${unique}-${site}`)
  const output = resolve(folder, `${unique}-${site}.pdf`)
  const sqlite = resolve(stationFolder(site), "queue.sqlite3")
  const profile = {
    ...env,
    X_PRINTER_URL: origin,
    X_PRINTER_DEVICE_ID: site,
    X_PRINTER_DEVICE_TOKEN: windowsQueues ? tokens.get(site)! : "",
    X_PRINTER_DB: sqlite,
    X_PRINTER_OUTPUT: output,
    X_PRINTER_SIMULATOR_PROFILE: "office"
  }
  const args = windowsQueues ? ["--background", "--virtual-printer"] : []
  const child = Bun.spawn([nativeExecutable, ...args], {
    env: { ...profile, MYGO_AUTOMATION: ui.socket, X_PRINTER_TEST_LANGUAGE: language },
    stdin: "pipe",
    stdout: "inherit",
    stderr: "inherit"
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

// Fullwidth digits exercise East Asian font selection alongside English text.
const fullwidthOne = "\uff11"
const fullwidthTwo = "\uff12"

async function makeFiles() {
  const pdf = await PDFDocument.create()
  for (const number of [1, 2, 3]) {
    const page = pdf.addPage()
    page.drawText(`Print test ${number}`, { x: 80, y: 650, size: 36 })
    page.drawRectangle({ x: 120 * number, y: 360, width: 100, height: 100 })
  }
  await Bun.write(resolve(folder, "pages.pdf"), await pdf.save())
  const doc = new Document({
    sections: [
      { children: [new Paragraph(`X Printer preview ${fullwidthOne}`), new Paragraph("Printing from a browser")] }
    ]
  })
  await Bun.write(resolve(folder, "test.docx"), await Packer.toBuffer(doc))
  const outline = new Document({
    sections: [
      {
        children: [
          new Paragraph({ text: "Release plan", heading: HeadingLevel.HEADING_1 }),
          new Paragraph("First draft"),
          new Paragraph({ text: "Schedule", heading: HeadingLevel.HEADING_2 }),
          new Paragraph("Second draft"),
          new Paragraph({ children: [new PageBreak()] }),
          new Paragraph({ text: "Appendix", heading: HeadingLevel.HEADING_1 }),
          new Paragraph("Final version")
        ]
      }
    ]
  })
  await Bun.write(resolve(folder, "outline.docx"), await Packer.toBuffer(outline))
  const styled = new Document({
    sections: [
      {
        children: [
          new Paragraph({
            children: [new TextRun({ text: "Vector PDF", font: "Liberation Sans", bold: true, italics: true })]
          }),
          new Paragraph({
            children: [
              new TextRun({
                text: `X ${fullwidthOne}`,
                font: { ascii: "Liberation Sans", eastAsia: "Noto Sans SC" }
              })
            ]
          }),
          new Paragraph({
            children: [
              new ImageRun({
                data: await Bun.file("public/app-icon.png").arrayBuffer(),
                transformation: { width: 32, height: 32 }
              })
            ]
          }),
          new Paragraph({ children: [new PageBreak()] }),
          new Paragraph({ children: [new TextRun({ text: "Excluded", font: "Liberation Sans", italics: true })] })
        ]
      }
    ]
  })
  await Bun.write(resolve(folder, "fonts.docx"), await Packer.toBuffer(styled))
}

async function checkEmbeddedFonts(path: string) {
  const bytes = await Bun.file(path).arrayBuffer()
  const pdf = await PDFDocument.load(bytes)
  const fonts = []
  for (const [, object] of pdf.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFDict) || !object.has(PDFName.of("FontFile2"))) continue
    const name = object.lookup(PDFName.of("FontName"), PDFName).decodeText()
    assert.match(name, /^[A-Z]{6}\+/)
    const stream = object.lookup(PDFName.of("FontFile2"))
    assert(stream instanceof PDFRawStream)
    const data = decodePDFRawStream(stream).decode()
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
    const tables = fontTables(view, data.byteLength)
    const glyphs = view.getUint16(tables.get("maxp")!.offset + 4)
    assert(glyphs > 1 && glyphs < 100 && data.length < 64 * 1024, `Expected a subset of ${name}, got ${glyphs} glyphs`)
    fonts.push(name.slice(7))
  }
  assert(fonts.length > 0 && bytes.byteLength < 128 * 1024)
  assert.equal(pdf.getPage(0).node.Resources()!.lookup(PDFName.Font, PDFDict).keys().length, fonts.length)
  console.log(`PASS ${bytes.byteLength} byte PDF with ${fonts.join(", ")} subsets`)
  return { pdf, fonts }
}

async function openSettings() {
  browser("wait", ".print-trigger")
  browser("click", ".print-trigger")
  browser("wait", ".settings[role=dialog][data-open]")
  await until(
    () => evaluate(`document.querySelector('.send button').getBoundingClientRect().bottom <= innerHeight`),
    "Submit out of view"
  )
}

const customMargins = { top: 12, bottom: 28, left: 32, right: 16 }
function setCustomMargins() {
  browser("click", ".page-margins .option label:last-child")
  for (const [side, value] of Object.entries(customMargins)) browser("fill", `#margin-${side}`, String(value))
}

function checkMarginPreview(width: number, height: number) {
  const { top, bottom, left, right } = customMargins
  const corners = [
    [left, top],
    [width - right, top],
    [left, height - bottom],
    [width - right, height - bottom]
  ]
  assert(
    evaluate(`(() => {
    const page = document.querySelector('.xp-editor canvas[data-index]')
    const context = page.getContext('2d')
    return ${JSON.stringify(corners)}.every(([horizontal, vertical]) => {
      const pixels = context.getImageData(horizontal * page.width / ${width} - 4, vertical * page.height / ${height} - 4, 9, 9).data
      for (let index = 0; index < pixels.length; index += 4) {
        if (pixels[index + 2] > pixels[index] + 8 && pixels[index + 3] > 100) return true
      }
      return false
    })
  })()`),
    `Missing DOCX margin guides on ${width} × ${height} mm paper`
  )
}

function checkExportedMargins() {
  browser("upload", "#file", resolve(folder, "docx-output.pdf"))
  browser("wait", ".xp-paper canvas")
  const [left, top] = evaluate(`(() => {
    const page = document.querySelector('.xp-paper canvas')
    const pixels = page.getContext('2d').getImageData(0, 0, page.width, page.height).data
    let left = page.width, top = page.height
    for (let index = 0; index < pixels.length; index += 4) {
      if (pixels[index] >= 100 || pixels[index + 3] < 200) continue
      left = Math.min(left, index / 4 % page.width)
      top = Math.min(top, Math.floor(index / 4 / page.width))
    }
    return [210 * left / page.width, 297 * top / page.height]
  })()`)
  assert(
    Math.abs(left - customMargins.left) < 2 && top >= customMargins.top - 1 && top < customMargins.top + 5,
    `Unexpected text origin in the exported PDF at ${left}, ${top} mm`
  )
  click(en.remove_file)
  waitAction(en.choose)
  console.log("PASS custom DOCX margins in the stored PDF")
}

async function checkMobilePdf() {
  // Emulate WebKit 18.0 in the worker, independently of the browser's mobile user agent.
  evaluate(`(() => {
    const OriginalWorker = window.Worker
    window.Worker = class extends OriginalWorker {
      constructor(url, options) {
        if (!String(url).includes("pdf.worker")) {
          super(url, options)
          return
        }
        window.Worker = OriginalWorker
        const source = 'import "data:text/javascript,delete%20Promise.try"; import ' + JSON.stringify(new URL(url, location.href).href)
        const script = URL.createObjectURL(new Blob([source], { type: "text/javascript" }))
        super(script, options)
        this.addEventListener("message", () => URL.revokeObjectURL(script), { once: true })
      }
    }
  })()`)
  browser("upload", "#file", resolve(folder, "pages.pdf"))
  browser("wait", ".xp-paper canvas")
  browser("tap", `button[aria-label="${en.doc_next}"]`)
  await until(
    () =>
      evaluate(
        `document.querySelector('.xp-pager input').value === '2' && !!document.querySelector('.xp-paper canvas')`
      ),
    "Mobile PDF did not render the second page"
  )
  click(en.remove_file)
  waitAction(en.choose)
  console.log("PASS mobile PDF preview and navigation without native Promise.try")
}

async function checkEditorTouch() {
  const id = crypto.randomUUID()
  await database`INSERT INTO access_codes (id, name, enabled, starts_at) VALUES (${id}, 'Office', true, now())`
  browser("set", "device", "iPhone 14")
  browser("open", `${origin}/#access=${id}`)
  browser("wait", ".intake-title")
  await checkMobilePdf()
  const button = (label: string) => `button[aria-label="${label}"]`
  browser("upload", "#file", resolve(folder, "test.docx"))
  browser("wait", ".xp-toolbar button")
  assert(evaluate(`navigator.maxTouchPoints > 0 && matchMedia("(pointer: coarse)").matches`))
  browser("tap", button(en.doc_outline))
  browser("wait", ".xp-outline a")
  assert.equal(evaluate(`document.querySelector('.xp-outline a').innerText`), en.doc_page_number.replace("{page}", "1"))
  browser("tap", ".xp-outline a")
  await until(() => !evaluate(`!!document.querySelector('.xp-outline')`), "Outline did not dismiss")
  browser("tap", ".xp-editor canvas[data-index]")
  await until(() => evaluate("document.activeElement.matches('.ce-inputarea')"), "Touch did not focus the document")
  browser("press", "End")
  browser("press", "z")
  await until(() => evaluate(`!document.querySelector('${button(en.doc_undo)}').disabled`), "Touch editing failed")
  browser("tap", button(en.doc_select_all))
  browser("tap", ".xp-font-trigger")
  browser("wait", ".xp-font-menu")
  browser("fill", ".xp-font-menu input", "Liberation")
  checkLayout("editor-font-touch")
  browser("tap", ".xp-font-menu [role=menuitemradio]")
  await menuClosed()
  await until(
    () => evaluate("document.querySelector('.xp-font-trigger').innerText.trim() === 'Liberation Sans'"),
    "Font selection failed"
  )
  browser("tap", `.xp-type [aria-description="${en.doc_size}"]`)
  browser("wait", ".xp-menu")
  checkLayout("editor-size-touch")
  browser("tap", ".xp-menu [role=menuitemradio]:nth-child(8)")
  await menuClosed()
  assert.equal(evaluate(`document.querySelector('.xp-type [aria-description="${en.doc_size}"]').innerText`), "20")
  browser("tap", button(en.doc_search))
  browser("fill", ".xp-search input", "z")
  await until(
    () => evaluate(`document.querySelector('.xp-search output').innerText === '1/1'`),
    "Inserted text not found"
  )
  assert.deepEqual(
    evaluate(`Array.from(document.querySelectorAll('.xp-search input'), input => input.offsetHeight)`),
    [32, 32]
  )
  checkLayout("editor-search-touch")
  browser("tap", `.xp-search ${button(en.doc_close)}`)
  browser("tap", ".print-trigger")
  browser("wait", ".settings[role=dialog][data-open]")
  checkLayout("editor-settings-touch")
  browser("tap", ".print-close")
  assert(evaluate("!document.querySelector('.settings[data-open]')"))
  console.log("PASS touch editing, page navigation, font selection, search and print drawer")
}

async function checkEditor() {
  browser("upload", "#file", resolve(folder, "outline.docx"))
  browser("wait", ".xp-toolbar button")
  await until(
    () => evaluate(`document.querySelectorAll('.xp-editor canvas[data-index]').length === 2`),
    "Missing page break"
  )
  const zoom = () => evaluate(`parseInt(document.querySelector('.xp-zoom [aria-haspopup]').innerText)`)
  function wheel(key: "ctrlKey" | "metaKey" | "none", deltaY: number) {
    return evaluate(`(() => {
      const area = document.querySelector('.xp-viewport')
      const rect = area.getBoundingClientRect()
      return area.dispatchEvent(new WheelEvent('wheel', {
        bubbles: true, cancelable: true, ${key}: true, deltaY: ${deltaY},
        clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2
      }))
    })()`)
  }
  const original = zoom()
  const center = () =>
    evaluate(`(() => {
    const scroll = document.querySelector('.xp-viewport').getBoundingClientRect()
    const paper = document.querySelector('.xp-editor canvas').getBoundingClientRect()
    return [(scroll.left + scroll.width / 2 - paper.left) / paper.width, (scroll.top + scroll.height / 2 - paper.top) / paper.height]
  })()`)
  const point = center()
  assert(wheel("none", -100))
  assert.equal(zoom(), original)
  assert(!wheel("ctrlKey", -100))
  await until(() => zoom() > original, "Control + wheel did not zoom in")
  assert(
    center().every((value: number, index: number) => Math.abs(value - point[index]) < 0.005),
    "Wheel zoom lost its anchor"
  )
  assert(!wheel("metaKey", 100))
  await until(() => zoom() === original, "Command + wheel did not zoom out")
  click(en.doc_fit)
  checkLayout("editor-desktop")
  assert.equal(evaluate("document.querySelector('#margin').value"), "20")
  browser("fill", "#margin", "18")
  click(en.margin_custom)
  assert.deepEqual(evaluate(`Array.from(document.querySelectorAll('.margin-grid input'), input => input.value)`), [
    "18",
    "18",
    "18",
    "18"
  ])
  click(en.margin_uniform)
  setCustomMargins()
  checkMarginPreview(210, 297)
  checkLayout("editor-margins")
  click(en.landscape)
  checkMarginPreview(297, 210)
  click(en.portrait)
  click(en.margin_uniform)
  assert.equal(evaluate("document.querySelector('#margin').value"), "18")
  click(en.margin_custom)
  checkMarginPreview(210, 297)
  click(en.doc_next_tools)
  await until(
    () => evaluate(`document.querySelector('.xp-strip [data-slot=scroll-area-viewport]').scrollLeft > 0`),
    "Toolbar did not scroll"
  )
  click(en.doc_previous_tools)
  await until(
    () => evaluate(`document.querySelector('.xp-strip [data-slot=scroll-area-viewport]').scrollLeft === 0`),
    "Toolbar did not reset"
  )
  click(en.doc_search)
  browser("fill", ".xp-search input", "draft")
  await until(() => evaluate(`document.querySelector('.xp-search output').innerText === '1/2'`), "Cannot search DOCX")
  browser("fill", `.xp-search input[aria-label="${en.doc_replace_with}"]`, "edition")
  click(en.doc_replace)
  await until(
    () => evaluate(`document.querySelector('.xp-search output').innerText === '1/1'`),
    "Replace changed the wrong number of matches"
  )
  click(en.doc_replace_all)
  await until(() => evaluate(`document.querySelector('.xp-search output').innerText === '0/0'`), "Replace all failed")
  browser("click", `.xp-search button[aria-label="${en.doc_close}"]`)
  click(en.doc_width)
  browser("set", "viewport", "360", "780")
  await until(
    () => evaluate("document.querySelector('.xp-viewport').clientHeight > innerHeight * .65"),
    "Document preview is too short"
  )
  checkLayout("editor-mobile")
  click(en.doc_outline)
  browser("wait", ".xp-outline nav a")
  checkLayout("editor-outline")
  assert.equal(evaluate("getComputedStyle(document.querySelector('.xp-outline')).transitionDuration"), "0.24s")
  assert.deepEqual(evaluate(`Array.from(document.querySelectorAll('.xp-outline a span'), item => item.innerText)`), [
    "Release plan",
    "Schedule",
    "Appendix"
  ])
  click("Appendix")
  await until(() => evaluate(`document.querySelector('.xp-pager input').value === '2'`), "Outline navigation failed")
  browser("click", `[aria-label="${en.doc_select_all}"]`)
  assert(evaluate(`document.querySelector('.xp-strip [data-slot=scroll-area-viewport]').scrollLeft > 0`))
  browser("click", `[aria-label="${en.doc_bold}"]`)
  await until(
    () => evaluate(`document.querySelector('[aria-label="${en.doc_bold}"]').ariaPressed === 'true'`),
    "Bold did not apply"
  )
  click(en.doc_undo)
  await openSettings()
  assert.equal(evaluate("getComputedStyle(document.querySelector('.settings')).transitionDuration"), "0.24s")
  assert(
    evaluate(`document.querySelector('.settings[data-open]').getBoundingClientRect().top >= innerHeight / 4 - 1`),
    "The print drawer should leave at least a quarter of the screen visible"
  )
  browser("click", "#margin-right")
  checkLayout("editor-margins-mobile")
  assert.equal(evaluate("document.querySelector('#margin-right').value"), String(customMargins.right))
  browser("click", "#paper")
  browser("wait", "[role=listbox]")
  browser("press", "Escape")
  assert(evaluate("!!document.querySelector('.settings[data-open]') && !document.querySelector('[role=listbox]')"))
  chooseOption("#paper", "Letter")
  browser("click", ".print-close")
  browser("set", "media", "reduced-motion")
  await openSettings()
  assert.equal(evaluate("getComputedStyle(document.querySelector('.settings')).transitionDuration"), "0s")
  browser("set", "media")
  assert.equal(evaluate(`document.querySelector('#paper').innerText`), "Letter")
  browser("set", "viewport", "320", "568")
  const settings = ".settings-scroll [data-slot=scroll-area-viewport]"
  assert(
    evaluate(`document.querySelector('${settings}').scrollHeight > document.querySelector('${settings}').clientHeight`)
  )
  browser("click", "#copies")
  assert(
    evaluate(`document.querySelector('${settings}').scrollTop > 0 &&
    document.querySelector('#copies').getBoundingClientRect().bottom <= document.querySelector('.send').getBoundingClientRect().top`),
    "Cannot reach the last option in a short drawer"
  )
  checkLayout("editor-print-small")
  browser("press", "Escape")
  browser("set", "viewport", "1280", "800")
  click(en.remove_file)
  console.log("PASS DOCX formatting, outline, search, replace, wheel zoom and mobile print settings")
}

async function insertPageBreak() {
  browser("wait", ".xp-toolbar button")
  browser("click", ".xp-editor canvas[data-index]")
  browser("press", "End")
  browser("click", `[aria-label="${en.doc_break}"]`)
  browser("press", "x")
  await until(
    () => evaluate("document.querySelectorAll('.xp-editor canvas[data-index]').length === 2"),
    "Page break not applied"
  )
}

async function checkInsertions() {
  browser("upload", "#file", resolve(folder, "test.docx"))
  browser("wait", ".xp-toolbar button")
  const canvas = ".xp-editor canvas[data-index]"
  browser("click", canvas)
  browser("press", "End")
  browser("upload", ".xp-format input[accept*=image]", resolve("public/app-icon.png"))
  await until(
    () =>
      evaluate(`(() => {
    const page = document.querySelector('${canvas}')
    const pixels = page.getContext('2d').getImageData(0, 0, page.width, page.height).data
    for (let index = 0; index < pixels.length; index += 4) {
      if (pixels[index + 2] - pixels[index] > 80 && pixels[index + 3] > 200) return true
    }
    return false
  })()`),
    "Image was not drawn on the page"
  )
  browser("click", `[aria-label="${en.doc_undo}"]`)
  browser("click", canvas)
  browser("press", "End")
  browser("click", `[aria-label="${en.doc_table}"]`)
  browser("wait", ".xp-menu")
  click("3 × 3")
  await menuClosed()
  await until(
    () =>
      evaluate(`(() => {
    const page = document.querySelector('${canvas}')
    const pixels = page.getContext('2d').getImageData(0, 0, page.width, page.height).data
    for (let row = 0; row < page.height; row++) {
      let dark = 0
      for (let column = 0; column < page.width; column++) {
        if (pixels[(row * page.width + column) * 4] < 220) dark++
      }
      if (dark > page.width * .6) return true
    }
    return false
  })()`),
    "Table borders not drawn"
  )
  checkLayout("editor-table")
  click(en.remove_file)
  browser("upload", "#file", resolve(folder, "test.docx"))
  await insertPageBreak()
  click(en.remove_file)
  console.log("PASS DOCX image, table and page break insertion")
}

async function submitDevice(id: string) {
  const dialog = "[role=dialog]"
  browser("click", `${dialog} button[type=submit]`)
  browser("wait", `${dialog} input[readonly]`)
  const fields = evaluate(`Array.from(document.querySelectorAll('${dialog} input'), input => input.value)`)
  assert.equal(fields[0], origin)
  assert.equal(fields.length, 2)
  assert(/^xp_[A-Za-z0-9_-]{43}$/.test(fields[1]))
  tokens.set(id, fields[1])
  browser("click", `${dialog} [data-slot=dialog-footer] button`)
  await until(() => evaluate(`!document.querySelector('${dialog}')`), "Token dialog did not close")
  const [station] = await database`SELECT id FROM devices WHERE remark=${stationLabel(id)} AND deleted_at IS NULL`
  if (stationIds.has(id)) assert.equal(stationId(id), station.id)
  stationIds.set(id, station.id)
  browser("wait", stationRow(id))
}

async function checkWindowsQueue(adminStatus: (path: string, data: object) => number) {
  const deviceId = stationId(east)
  const [{ id: printerId }] = await database`SELECT id FROM printers WHERE device_id=${deviceId}`
  const access = crypto.randomUUID()
  const job = "AAAABBBBCCCCDDDD"
  const ref = "e".repeat(32)
  const input = { deviceId, printerId, version: 1, ref, previousId: null }
  const remove = (values: object) => adminStatus("/remove-job", values)
  const again = async () => {
    const [last] = await database`SELECT removal->>'id' AS id FROM printers WHERE id=${printerId}`
    return remove({ ...input, previousId: last.id })
  }
  await database`INSERT INTO access_codes(id,name,enabled,starts_at) VALUES(${access},'Windows',true,now())`
  await database`INSERT INTO print_jobs(id,access,submission,object_key,sha256,settings,pages,state,attempt,device_id,printer,target,destination,client)
    VALUES (${job},${access},${crypto.randomUUID()},'test','test','{}',2,'failed',1,${deviceId},${simulatorName},${printerId},'East desk','{}')`
  const report = async (token = ref, removalResult?: object, status = 0x2012, enabled = true) => {
    const windows = {
      status: 0x100000,
      attributes: 0x80,
      blocker: { id: 4, status, printed: 1, job, ref: token }
    }
    const response = await device("heartbeat", {
      deviceId: east,
      enabled,
      printers: [{ ...drivers(false)[0], fault: "attention", windows }],
      removalResult
    })
    assert(response.ok)
    return response.json()
  }
  assert.equal(remove(input), 409)
  await report()
  await report()
  const logs =
    await database`SELECT detail FROM device_diagnostics WHERE device_id=${deviceId} AND code='printer_status' AND job=${job}`
  assert.equal(logs.length, 1)
  assert.match(logs[0].detail, /printer=0x100000 .*USER_INTERVENTION Windows job 4 status=0x2012/)
  const unrelated = await device("heartbeat", {
    deviceId: east,
    enabled: true,
    printers: [
      {
        ...drivers(false)[0],
        fault: "attention",
        windows: { status: 0, attributes: 0, blocker: { id: 5, status: 1, printed: 0 } }
      }
    ]
  })
  assert(unrelated.ok)
  const [otherJob] = await database`SELECT job FROM device_diagnostics WHERE device_id=${deviceId}
    AND code='printer_status' AND detail LIKE '%Windows job 5 %'`
  assert.equal(otherJob.job, null)
  assert.equal(remove(input), 409)
  await report()
  assert.equal(remove({ ...input, ref: "f".repeat(32) }), 409)
  assert.equal(remove({ ...input, deviceId: stationId(west) }), 409)
  assert.equal(remove({ ...input, version: 2 }), 409)
  await report(ref, undefined, 16)
  assert.equal(remove(input), 409)
  await report(ref, undefined, 0x2012, false)
  assert.equal(remove(input), 409)
  await report()
  await database`UPDATE printers SET seen=now()-interval '31 seconds' WHERE id=${printerId}`
  assert.equal(remove(input), 409)
  await report()
  await text(en.fault_attention)
  stationAction(east, en.windows_queue)
  await text(job)
  click(en.queue_remove)
  await text(en.queue_warning)
  await report(ref, undefined, 16)
  await text(en.queue_unavailable)
  await report()
  await text(en.queue_allowed)
  click(en.queue_remove)
  await text(en.queue_warning)
  checkLayout("windows-removal")
  browser("set", "viewport", "360", "780")
  checkLayout("windows-removal-mobile")
  click(en.queue_confirm)
  await text(en.removal_pending)
  assert.equal(remove(input), 409)
  assert.equal((await (await publish(west, true)).json()).remove, undefined)
  const { remove: cmd } = await report()
  assert.deepEqual(cmd, { id: cmd.id, printer: simulatorName, ref, ttlMs: 15000 })
  assert.equal((await report()).remove, undefined)
  assert.equal(remove(input), 409)
  await report(ref, { id: crypto.randomUUID(), state: "accepted" })
  const [inFlight] = await database`SELECT removal->>'state' AS state FROM printers WHERE id=${printerId}`
  assert.equal(inFlight.state, "sent")
  await report(ref, { id: cmd.id, state: "failed", error: 5 })
  await text("Win32 5")
  assert.equal(remove(input), 409)
  assert.equal(await again(), 200)
  assert.equal((await report("a".repeat(32))).remove, undefined)
  await report()
  assert.equal(await again(), 200)
  assert.equal((await report(ref, undefined, 2)).remove, undefined)
  await report()
  assert.equal(await again(), 200)
  await database`UPDATE print_jobs SET state='printing' WHERE id=${job}`
  assert.equal((await report()).remove, undefined)
  assert.equal(await again(), 409)
  await database`UPDATE print_jobs SET state='failed' WHERE id=${job}`
  const expire = () =>
    database`UPDATE printers SET removal=jsonb_set(removal,'{requestedAt}',to_jsonb((removal->>'requestedAt')::bigint-60000)) WHERE id=${printerId}`
  assert.equal(await again(), 200)
  await expire()
  assert.equal((await report()).remove, undefined)
  const [expired] = await database`SELECT removal->>'state' AS state FROM printers WHERE id=${printerId}`
  assert.equal(expired.state, "expired")
  assert.equal(await again(), 200)
  await database`UPDATE printers SET removal=jsonb_set(removal,'{requestedAt}',to_jsonb((removal->>'requestedAt')::bigint-33000)) WHERE id=${printerId}`
  const late = (await report()).remove
  assert(late.ttlMs > 0 && late.ttlMs <= 12000)
  await expire()
  assert.equal((await report(ref, { id: late.id, state: "accepted" })).remove, undefined)
  const [unknown] = await database`SELECT removal->>'state' AS state FROM printers WHERE id=${printerId}`
  assert.equal(unknown.state, "unknown")
  assert.equal(await again(), 200)
  const retry = (await report()).remove
  assert.notEqual(retry.id, cmd.id)
  assert(
    (
      await device("heartbeat", {
        deviceId: east,
        enabled: true,
        printers: drivers(false),
        removalResult: { id: retry.id, state: "accepted" }
      })
    ).ok
  )
  await text(en.removal_accepted)
  assert.equal(remove(input), 409)
  const [final] =
    await database`SELECT j.state, p.ready, p.windows FROM print_jobs j JOIN printers p ON j.target=p.id WHERE j.id=${job}`
  assert.deepEqual(final, { state: "failed", ready: true, windows: null })
  const audit = await database`SELECT detail FROM device_diagnostics WHERE device_id=${deviceId}
    AND job=${job} AND code='queue_removal' ORDER BY received_at, occurred_at`
  assert.deepEqual(
    audit.filter(row => row.detail.includes(late.id)).map(row => row.detail.split(" · ").at(-2)),
    ["pending", "sent", "unknown"]
  )
  browser("press", "Escape")
  browser("set", "viewport", "1280", "800")
  console.log("PASS Windows fault diagnostics, scoped queue removal, stale work, failure, recovery and no reprint")
}

async function checkDeviceAccess() {
  section("printers")
  await text(en.no_stations)
  assert.deepEqual(
    evaluate("Array.from(document.querySelectorAll('.admin-nav nav a'), item => item.dataset.section)"),
    ["codes", "printers", "keys", "queue", "history", "storage", "logs"]
  )
  assert.equal(evaluate("location.search"), "?section=printers")
  const dialog = "[role=dialog]"
  for (const id of [east, west, ...nativeSites]) {
    click(en.add_device)
    browser("wait", `${dialog} input[name=remark]`)
    browser("fill", `${dialog} input[name=remark]`, stationLabel(id))
    if (id === east) checkLayout("device-new")
    await submitDevice(id)
  }
  assert.equal(new Set(tokens.values()).size, tokens.size)
  const initial = tokens.get(east)!
  const [stored] = await database`SELECT token_hash FROM devices WHERE id=${stationId(east)}`
  assert(stored.token_hash === new Bun.CryptoHasher("sha256").update(initial).digest("hex"))
  const overview = evaluate(`fetch('/api/admin').then(response => response.text())`)
  assert(!overview.includes(initial) && !overview.includes(stored.token_hash))
  assert.equal((await fetch(`${origin}/api/admin/devices`, { method: "POST", body: "{}" })).status, 401)
  const adminStatus = (path: string, data: object) =>
    evaluate(`fetch('/api/admin/devices${path}', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(${JSON.stringify(data)})
  }).then(response => response.status)`)
  assert.equal(adminStatus("", { remark: stationLabel(east) }), 409)
  const spoof = { deviceId: west, enabled: true, printers: drivers(true) }
  assert.equal((await requestClaim(east)).status, 401)
  assert((await publish(east, false)).ok)
  assert((await publish(west, true)).ok)
  assert.equal((await device("heartbeat", spoof, initial)).status, 401)
  assert.equal((await requestClaim(west, initial)).status, 401)
  assert.equal((await device("heartbeat", { ...spoof, deviceId: "unknown" }, initial)).status, 401)
  assert.equal((await requestClaim(east, crypto.randomUUID())).status, 401)
  const paired = evaluate("fetch('/api/admin').then(response => response.text())")
  assert(!paired.includes(simulatorName) && !paired.includes(east) && !paired.includes("localName"))
  const incident = {
    eventId: crypto.randomUUID().replaceAll("-", ""),
    code: "printing",
    detail: "Windows submission: OpenPrinterW failed (Win32 5) — 拒绝访问",
    job: "FEDCBA9876543210",
    occurredAt: new Date().toISOString()
  }
  const batch = { deviceId: east, localIp: "192.0.2.7", mac: "02:ab:cd:01:02:03", events: [incident] }
  assert.equal((await fetch(`${origin}/api/admin/diagnostics`)).status, 401)
  assert.equal((await device("diagnostics", batch, tokens.get(west))).status, 401)
  assert.equal((await device("diagnostics", { deviceId: east, events: [{ ...incident, raw: "private" }] })).status, 400)
  assert((await device("diagnostics", batch)).ok)
  const replay = { ...batch, localIp: "192.0.2.8", events: [{ ...incident, detail: "retry" }] }
  assert((await device("diagnostics", replay)).ok)
  const storedEvents =
    await database`SELECT ip, local_ip, mac, detail FROM device_diagnostics WHERE device_id=${stationId(east)}`
  assert.equal(storedEvents.length, 1)
  assert.deepEqual(storedEvents[0], {
    ip: "127.0.0.1",
    local_ip: batch.localIp,
    mac: batch.mac.toUpperCase(),
    detail: incident.detail
  })
  const legacy = { eventId: "b".repeat(32), code: "crash", job: "0000000000000001", occurredAt: incident.occurredAt }
  assert((await device("diagnostics", { deviceId: west, events: [legacy] })).ok)
  const ipv6 = { ...legacy, eventId: "c".repeat(32), job: "0000000000000002" }
  assert((await device("diagnostics", { deviceId: west, localIp: "2001:db8::5", events: [ipv6] })).ok)
  section("logs")
  await text(en.diagnostic_crash)
  await text(en.diagnostic_printing)
  await text(incident.detail)
  await text(batch.localIp)
  await text(batch.mac.toUpperCase())
  await text("127.0.0.1")
  await text(en.not_recorded)
  checkLayout("device-logs")
  browser("set", "viewport", "360", "780")
  checkLayout("device-logs-mobile")
  browser("set", "viewport", "1280", "800")
  const searchLogs = (term: string) => {
    browser("fill", "input[name=query]", term)
    browser("press", "Enter")
  }
  for (const term of [incident.job, "openprinterw", batch.localIp, batch.mac, batch.mac.replaceAll(":", "-")]) {
    searchLogs("unrelated")
    await text(en.logs_empty)
    searchLogs(term)
    await text(incident.job)
    assert.equal(evaluate("document.querySelectorAll('.diagnostics tbody tr').length"), 1)
  }
  searchLogs("2001:DB8::5")
  await text(ipv6.job)
  searchLogs("127.0.0.1")
  await text(legacy.job)
  searchLogs("unrelated")
  await text(en.logs_empty)
  section("printers")
  assert(
    (
      await device("heartbeat", {
        deviceId: east,
        enabled: true,
        printers: [{ ...drivers(false)[0], fault: "paper_out" }]
      })
    ).ok
  )
  await text(en.fault_paper_out)
  assert((await publish(east, false)).ok)
  if (devicesOnly) await checkWindowsQueue(adminStatus)
  console.log("PASS diagnostic redaction, device binding, replay, IP and MAC search and paper-out visibility")
  const plain = await fetch(`${origin}/api/device/ws`, { headers: { Authorization: `Bearer ${initial}` } })
  assert.equal(plain.status, 400)
  assert.deepEqual(await plain.json(), { error: "upgrade" })
  const first = socketFor(initial)
  const second = socketFor(initial)
  const other = socketFor(tokens.get(west)!)
  await until(
    () => [first, second, other].every(socket => socket.readyState === WebSocket.OPEN),
    "Device sockets did not open"
  )
  stationAction(east, en.rotate_key)
  await text(en.rotate_warning)
  await submitDevice(east)
  await until(
    () => first.readyState === WebSocket.CLOSED && second.readyState === WebSocket.CLOSED,
    "Reset left an old socket open"
  )
  assert.equal(other.readyState, WebSocket.OPEN)
  const replacement = tokens.get(east)!
  assert(initial !== replacement)
  assert.equal((await requestClaim(east, initial)).status, 401)
  assert.equal(adminStatus("/revoke", { deviceId: stationId(east), version: 1 }), 409)
  assert((await publish(east, false)).ok)
  const current = socketFor(replacement)
  await until(() => current.readyState === WebSocket.OPEN, "Replacement token failed")
  browser("set", "viewport", "360", "780")
  stationAction(east, en.revoke_access)
  await text(en.revoke_warning)
  checkLayout("device-revoke-mobile")
  browser("click", `${dialog} button[type=submit]`)
  await text(en.revoked)
  await until(() => current.readyState === WebSocket.CLOSED, "Revoke left the old socket open")
  assert.equal(other.readyState, WebSocket.OPEN)
  other.close()
  const rejected = socketFor(replacement)
  await until(() => rejected.readyState === WebSocket.CLOSED, "Revoked socket reconnected")
  assert.equal((await device("heartbeat", { ...spoof, deviceId: east })).status, 401)
  assert.equal((await requestClaim(east)).status, 401)
  assert((await publish(west, true)).ok)
  const rows = await database`SELECT device_id, ready FROM printers`
  assert(rows.some(row => row.device_id === stationId(east) && !row.ready))
  assert(rows.some(row => row.device_id === stationId(west) && row.ready))
  checkLayout("devices-mobile")
  browser("set", "viewport", "320", "640")
  checkLayout("devices-en-small")
  browser("set", "viewport", "1280", "800")
  checkLayout("devices")
  stationAction(east, en.issue_key)
  await submitDevice(east)
  assert.equal((await requestClaim(east, replacement)).status, 401)
  section("codes")
  console.log(
    "PASS per-device issuance, identity binding, rotation, revocation, WebSocket isolation and reauthorization"
  )
}

async function reconnectStation(client: ReturnType<typeof launch>) {
  section("printers")
  stationAction(client.site, en.revoke_access)
  browser("click", "[role=dialog] button[type=submit]")
  await text(en.revoked)
  await client.ui.waitForRevocation()
  stationAction(client.site, en.issue_key)
  await submitDevice(client.site)
  const token = tokens.get(client.site)!
  await client.ui.reconnect(token)
  client.profile.X_PRINTER_DEVICE_TOKEN = token
  section("codes")
}

async function checkStationControls(access: string) {
  const row = stationRow(east)
  const publishedName = async () => {
    const response = await fetch(origin + "/api/access", { headers: { "x-print-access": access } })
    const { printers }: Access = await response.json()
    return printers.find(item => item.id === targets.get(east))?.name
  }
  assert((await publish(east, false)).ok)
  assert.equal(await publishedName(), stationLabel(east))
  stationAction(east, en.manage_device)
  browser("wait", ".device input[name=remark]")
  checkLayout("printer-settings-mobile")
  browser("fill", ".device input[name=remark]", stationLabel(west))
  browser("fill", ".device input[name=timeoutSeconds]", "90")
  browser("click", ".device button[type=submit]")
  await text(en.duplicate_device)
  assert.equal(await publishedName(), stationLabel(east))
  const [unchanged] = await database`SELECT timeout_seconds FROM printers WHERE id=${targets.get(east)!}`
  assert.equal(unchanged.timeout_seconds, 45)
  browser("fill", ".device input[name=remark]", "East reception")
  browser("fill", ".device input[name=timeoutSeconds]", "45")
  browser("click", ".device button[type=submit]")
  await text("East reception")
  assert.equal(await publishedName(), "East reception")
  openMenu(`${row} [aria-haspopup=menu]`, [
    en.manage_device,
    en.disable,
    en.rotate_key,
    en.revoke_access,
    en.delete_printer
  ])
  checkLayout("printer-center-menu")
  click(en.disable)
  await until(
    () => evaluate(`document.querySelector('${row}').innerText.includes('${en.paused}')`),
    "Station was not disabled"
  )
  assert((await publish(east, false)).ok)
  assert.equal(await publishedName(), undefined)
  stationAction(east, en.enable)
  await until(
    () => evaluate(`document.querySelector('${row}').innerText.includes('${en.printer_enabled}')`),
    "Printer was not enabled"
  )
  assert.equal(await publishedName(), "East reception")
  console.log("PASS shared printer label, atomic settings, duplicate rejection and availability across heartbeats")
}

async function checkStationDeletion() {
  const deviceId = stationId(west)
  const row = stationRow(west)
  const target = targets.get(west)!
  const link = crypto.randomUUID()
  const [history] = await database`SELECT id FROM print_jobs WHERE device_id=${deviceId} AND state='completed' LIMIT 1`
  await database`INSERT INTO access_codes (id, name, enabled, starts_at, printer_id) VALUES (${link}, 'Fixed', true, now(), ${target})`
  const connection = socketFor(tokens.get(west)!)
  await until(() => connection.readyState === WebSocket.OPEN, "Station did not connect")
  const printers = [...drivers(true), { name: "Private Windows queue", color: false, duplex: true }]
  const report = () => device("heartbeat", { deviceId: west, enabled: true, printers })
  assert((await report()).ok)
  browser("tap", ".admin-trigger")
  browser("wait", ".admin-drawer[data-open]")
  browser("tap", "[data-section=printers]")
  await until(
    () => evaluate(`!!document.querySelector('${row} + .printer-row.nested + .printer-row.nested')`),
    "Missing secondary printer"
  )
  assert(!evaluate("document.body.innerText.includes('Private Windows queue')"))
  checkLayout("printer-center-multi-mobile")
  const [secondary] = await database`SELECT id FROM printers WHERE device_id=${deviceId} AND id<>${target}`
  const nested = `[data-device="${secondary.id}"]`
  browser("tap", `${nested} [aria-label="${en.manage_device}"]`)
  browser("wait", ".device input[name=remark]")
  browser("fill", ".device input[name=remark]", "West backup")
  browser("fill", ".device input[name=timeoutSeconds]", "95")
  browser("tap", ".device button[type=submit]")
  await text("West backup")
  browser("tap", `${nested} [aria-label="${en.enable}"]`)
  browser("wait", `${nested} [aria-label="${en.disable}"]`)
  assert((await report()).ok)
  const queues =
    await database`SELECT name, enabled, timeout_seconds FROM printers WHERE device_id=${deviceId} ORDER BY name`
  assert.deepEqual(
    [...queues],
    [
      { name: "West backup", enabled: true, timeout_seconds: 95 },
      { name: "West desk", enabled: true, timeout_seconds: 60 }
    ]
  )
  const queued = ["EEEE000000000001", "EEEE000000000002", "EEEE000000000003", "EEEE000000000004"]
  for (const [index, id] of queued.entries()) {
    const printer = index % 2 === 1 ? secondary.id : target
    await database`INSERT INTO print_jobs(id,access,submission,object_key,sha256,settings,pages,state,device_id,printer,target,destination,client)
      SELECT ${id},access,${crypto.randomUUID()},object_key,sha256,settings || '{"color":false,"duplex":false}'::jsonb, pages,'queued',device_id,printer,${printer},destination,client
      FROM print_jobs WHERE id=${history.id}`
  }
  const claim = async () => {
    const response = await device("claim", { deviceId: west, printers: printers.map(printer => printer.name) })
    assert(response.ok)
    return (await response.json()).job
  }
  const first = await claim()
  assert.equal(first.id, queued[0])
  const reportEvent = (job: { id: string; lease: string }, state: string, detail?: string) =>
    device("event", { deviceId: west, id: job.id, lease: job.lease, state, detail })
  assert((await reportEvent(first, "blocked", "paper_jam")).ok)
  const second = await claim()
  assert.equal(second.id, queued[1])
  assert.equal(await claim(), null)
  assert((await report()).ok)
  const recovered = await claim()
  assert.equal(recovered.id, queued[0])
  assert.equal(await claim(), null)
  assert.equal((await database`SELECT failures FROM print_jobs WHERE id=${first.id}`)[0].failures, 0)
  assert((await reportEvent(recovered, "reconcile")).ok)
  assert((await reportEvent(second, "printing")).ok)
  assert((await reportEvent(second, "unsupported")).ok)
  assert((await reportEvent(second, "unsupported")).ok)
  const [rejection] = await database`SELECT state,detail FROM print_jobs WHERE id=${second.id}`
  assert.equal(rejection.state, "failed")
  assert.equal(rejection.detail, "capability")
  const next = await claim()
  assert.equal(next.id, queued[3])
  assert((await reportEvent(next, "invalid")).ok)
  assert.equal(await claim(), null)
  assert.equal((await database`SELECT state FROM print_jobs WHERE id=${next.id}`)[0].state, "failed")
  await database`DELETE FROM print_jobs WHERE id IN ${database(queued)}`
  console.log("PASS per-printer FIFO, blocked recovery, driver rejection, invalid PDFs and restore guard")
  browser("tap", `${nested} [aria-label="${en.disable}"]`)
  browser("wait", `${nested} [aria-label="${en.enable}"]`)
  const fixed: Access = await (await fetch(origin + "/api/access", { headers: { "x-print-access": link } })).json()
  assert.deepEqual(
    fixed.printers.map(printer => printer.name),
    ["West desk"]
  )
  const begin = async () => {
    browser("tap", `${row} [aria-haspopup=menu]`)
    browser("wait", "[role=menu]")
    click(en.delete_printer)
    await text(en.delete_printer_warning)
    assert.equal(evaluate("document.activeElement.getAttribute('aria-label')"), en.cancel)
  }
  await begin()
  checkLayout("printer-delete-mobile")
  click(en.cancel)
  await until(
    () => evaluate(`document.activeElement.matches('${row} [aria-haspopup=menu]')`),
    "Printer focus not restored"
  )
  assert((await report()).ok)
  await begin()
  click(en.delete_printer)
  await until(() => evaluate(`!document.querySelector('${row}, [role=dialog]')`), "Deleted station still listed")
  await until(() => connection.readyState === WebSocket.CLOSED, "Deleted station socket still open")
  assert.equal((await report()).status, 401)
  assert.equal((await requestClaim(west)).status, 401)
  assert((await publish(east, false)).ok)
  const access: Access = await (await fetch(origin + "/api/access", { headers: { "x-print-access": link } })).json()
  assert(access.fixedPrinter && access.printers.length === 0)
  assert.equal((await database`SELECT state FROM print_jobs WHERE id=${history.id}`)[0].state, "completed")
  const [deleted] =
    await database`SELECT token_hash, token_version FROM devices WHERE id=${deviceId} AND deleted_at IS NOT NULL`
  assert.equal(deleted.token_hash, null)
  assert.equal(
    evaluate(`fetch('/api/admin/devices/rotate', { method: 'POST',
    body: JSON.stringify({deviceId:'${deviceId}', version:${deleted.token_version}}) }).then(response => response.status)`),
    409
  )
  assert.equal(
    evaluate(`fetch('/api/admin/devices', { method: 'PATCH',
    body: JSON.stringify({deviceId:'${deviceId}',version:${deleted.token_version},printerId:'${target}',remark:'West desk',timeoutSeconds:45}) }).then(response => response.status)`),
    409
  )
  assert(!evaluate(`fetch('/api/admin').then(response => response.text()).then(body => body.includes('${deviceId}'))`))
  section("codes")
  await text(en.deleted_printer)
  browser("tap", `[aria-label="${en.actions.replace("{name}", "Fixed")}"]`)
  browser("wait", "[role=menu]")
  click(en.edit)
  browser("wait", ".code-form #printerId")
  assert.equal(evaluate("document.querySelector('#printerId').innerText"), en.deleted_printer)
  assert(evaluate("document.querySelector('.code-form button[type=submit]').disabled"))
  browser("tap", "[data-slot=dialog-close]")
  await until(() => evaluate("!document.querySelector('[role=dialog]')"), "Fixed link dialog did not close")
  console.log(
    "PASS multiple queues, deletion, cancellation, session invalidation, stale edits, fixed QR and retained history"
  )
}

async function checkHistory() {
  section("queue")
  await text(en.empty_jobs)
  const [{ id }] = await database`SELECT id FROM print_jobs WHERE device_id=${stationId(west)} AND pages=2 LIMIT 1`
  const history = (before?: number): JobHistory =>
    evaluate(`fetch('/api/admin/jobs${before ? `?before=${before}` : ""}').then(result => result.json())`)
  const original = history().jobs
  const job = original.find(item => item.id === id)!
  assert.equal(job.printer, "West desk")
  assert.equal(job.state, "completed")
  assert(job.finishedAt && Date.parse(job.finishedAt) >= Date.parse(job.createdAt))
  assert.equal(job.client.ip, "127.0.0.1")
  assert(job.client.userAgent && job.client.device && job.client.timeZone)
  assert.equal(job.client.mac, null)
  assert.equal(job.client.region, null)
  assert(!("objectKey" in job || "lease" in job || "deviceId" in job))
  section("history")
  await text(id)
  checkLayout("history-touch")
  const row = `[data-job="${id}"]`
  browser("tap", `${row} [aria-label="${en.job_details}"]`)
  await text(en.mac_unavailable)
  await text(job.client.userAgent)
  checkLayout("history-details-touch")
  browser("tap", "[data-slot=dialog-close]")
  await until(() => evaluate("!document.querySelector('[role=dialog]')"), "Job details did not close")
  browser("tap", `${row} [aria-label="${en.doc_preview}"]`)
  await until(() => evaluate("!!document.querySelector('.job-preview canvas')"), "History preview did not render")
  checkLayout("history-preview-touch")
  browser("tap", `[aria-label="${en.doc_next}"]`)
  await until(
    () =>
      evaluate(
        `document.querySelector('.xp-pager input').value === '2' && !!document.querySelector('.job-preview canvas')`
      ),
    "PDF pagination failed"
  )
  browser("tap", "[data-slot=dialog-close]")
  await until(() => evaluate("!document.querySelector('[role=dialog]')"), "PDF preview did not close")
  await database`INSERT INTO print_jobs (id, access, submission, object_key, sha256, settings, pages, state,
      device_id, printer, target, destination, client, finished_at)
    SELECT lpad(series::text, 16, '0'), access, gen_random_uuid(), 'test/' || series, sha256, settings, pages, 'failed',
      device_id, printer, target, destination, client, now()
    FROM print_jobs CROSS JOIN generate_series(1,52) series WHERE id=${id}`
  try {
    const first = history()
    const second = history(first.next!)
    const third = history(second.next!)
    assert.equal(first.jobs.length, 25)
    assert.equal(second.jobs.length, 25)
    assert.deepEqual(third.jobs.slice(2), original)
    assert.equal(third.next, null)
    assert.equal(
      new Set([...first.jobs, ...second.jobs, ...third.jobs].map(item => item.id)).size,
      52 + original.length
    )
    assert.deepEqual(first.jobs[0].client, job.client)
    assert.equal(first.jobs[0].printer, job.printer)
    assert.equal(evaluate("fetch('/api/admin/jobs?before=-1').then(result => result.status)"), 400)
    assert.equal(evaluate(`fetch('/api/admin/jobs/${first.jobs[0].id}/pdf').then(result => result.status)`), 404)
    await text(first.jobs[0].id)
    browser("click", `[aria-label="${en.next_page}"]`)
    await text(second.jobs[0].id)
    browser("click", `[aria-label="${en.previous_page}"]`)
    await text(first.jobs[0].id)
    const pending = "AABBCCDDEEFF0011"
    await database`INSERT INTO print_jobs (id, access, submission, object_key, sha256, settings, pages, state,
        device_id, printer, target, destination, client)
      SELECT ${pending}, access, gen_random_uuid(), 'test/cancel', sha256, settings, pages, 'queued',
        device_id, printer, target, destination,
        jsonb_set(client, '{ip}', '"2001:db8:abcd:1234:1111:2222:3333:4444"')
      FROM print_jobs WHERE id=${id}`
    browser("set", "media", "dark")
    section("queue")
    await text(pending)
    openMenu(`[data-job="${pending}"] [aria-haspopup=menu]`, [en.job_details, en.doc_preview, en.stop])
    click(en.job_details)
    await text(en.mac_unavailable)
    checkLayout("queue-details-ipv6-dark")
    assert.equal(
      evaluate(`fetch('/api/admin/resolve', {method:'POST',
      body: JSON.stringify({ id:'${pending}', attempt:0, from:'queued', state:'failed' }) }).then(result => result.status)`),
      200
    )
    await text(en.failed)
    await text(en.empty_jobs)
    const canceled = history().jobs[0]
    assert.equal(canceled.id, pending)
    assert(canceled.finishedAt)
    browser("tap", "[data-slot=dialog-close]")
    browser("set", "media", "light")
  } finally {
    await database`DELETE FROM print_jobs WHERE object_key LIKE 'test/%'`
  }
  console.log("PASS job history, cursor pagination, source details and retained PDF preview")
}

async function signIn() {
  browser("open", origin)
  waitAction(en.enter)
  browser("set", "viewport", "1440", "900")
  checkLayout("home")
  checkTabSwitch()
  checkLayout("jobs")
  checkTabSwitch(true)
  await checkPreferences()
  await checkFeedback()
  browser("set", "viewport", "360", "780")
  checkTabSwitch()
  checkLayout("jobs-mobile-en")
  checkTabSwitch(true)
  browser("hover", ".brand")
  browser("focus", "#link")
  browser("press", "Escape")
  checkLayout("home-mobile")
  browser("fill", "#link", "invalid")
  browser("press", "Enter")
  await text(en.bad_link)
  browser("open", origin + "/admin")
  await text(en.signin)
  checkLayout("login-mobile")
  browser("set", "viewport", "1280", "800")
  browser("open", origin + "/admin")
  await text(en.signin)
  checkLayout("login")
  await submitLogin()
  waitAction(en.new_code)
  await checkDeviceAccess()
  assert((await publish(east, false)).ok)
  assert((await publish(west, true)).ok)
  for (const site of nativeSites) clients.push(launch(site))
  for (const client of clients)
    await client.ui.connect(client.site, false, windowsQueues ? undefined : tokens.get(client.site))
  for (let count = 0; count < 80; count++) {
    const rows =
      await database`SELECT printers.id, devices.client_id, printers.enabled FROM printers JOIN devices ON printers.device_id=devices.id`
    if (rows.length === 2 + nativeSites.length) {
      for (const row of rows) {
        assert.equal(row.enabled, false)
        targets.set(row.client_id, row.id)
      }
      break
    }
    await Bun.sleep(250)
  }
  assert.equal(targets.size, 2 + nativeSites.length)
  await reconnectStation(clients[0])
  await clients[0].ui.exercise(origin, tokens.get("North")!, clients[0].child.stdin)
  await publish(east, false)
  await publish(west, true)
  browser("open", origin + "/admin")
  waitAction(en.new_code)
  recordOverlays()
  click(en.new_code)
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
  assert(
    evaluate(`(() => {
    const menu = document.querySelector('[role=menu]')
    const style = getComputedStyle(menu)
    const [originX, originY] = style.transformOrigin.split(" ").map(parseFloat)
    return originX === menu.offsetWidth && originY === 0 && style.transform === "none"
  })()`),
    "Menu must expand from its trigger"
  )
  const url = evaluate("document.querySelector('[role=menu] a[target=_blank]').href")
  assert(evaluate("document.querySelector('[role=menu] a[download]').href === document.querySelector('.qr img').src"))
  checkLayout("admin-code-menu")
  browser("press", "End")
  await until(() => evaluate("document.activeElement.innerText") === en.delete_code, "End did not select the last item")
  browser("press", "ArrowUp")
  assert.equal(evaluate("document.activeElement.innerText"), en.disable)
  browser("press", "ArrowUp")
  assert.equal(evaluate("document.activeElement.innerText"), en.edit)
  browser("press", "Enter")
  await menuClosed()
  browser("wait", ".code-form input[name=name]")
  expectOverlays()
  assert.equal(evaluate("document.querySelector('.code-form input[name=name]').value"), "E2E")
  assert(evaluate("!!document.activeElement.closest('[role=dialog]')"), "Editing dialog lost focus")
  browser("press", "Escape")
  await until(() => evaluate("!document.querySelector('[role=dialog]')"), "Editing dialog did not close")
  await until(
    () => evaluate("document.activeElement.matches('[aria-haspopup=menu]')"),
    "Editing did not return focus to the menu trigger"
  )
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
  click(en.copy_link)
  await text(en.copied)
  await menuClosed()
  click(en.view_qr)
  browser("wait", ".qr-view img")
  checkLayout("admin-qr")
  assert(evaluate("document.activeElement.matches('.qr-view [data-slot=dialog-title]')"))
  assert(
    evaluate(
      "document.querySelector('.qr-view img').width > 300 && document.querySelector('.qr-view img').src === document.querySelector('.qr img').src"
    )
  )
  browser("press", "Escape")
  await until(() => evaluate("!document.querySelector('[role=dialog]')"), "QR preview did not close")
  openCodeMenu()
  click(en.disable)
  await menuClosed()
  await text(en.paused)
  openCodeMenu(en.enable)
  click(en.enable)
  await menuClosed()
  await text(en.enabled)
  section("queue")
  await text(en.empty_jobs)
  section("printers")
  browser("open", origin + "/admin?section=printers")
  browser("wait", ".admin-bar input")
  browser("fill", ".admin-bar input", "missing-printer")
  await text(en.no_matches)
  browser("press", "Escape")
  await until(
    () => evaluate("document.querySelectorAll('[data-device]').length") === targets.size,
    "Printer search reset failed"
  )
  for (const [deviceId, id] of targets) {
    const form = `form[data-printer="${id}"]`
    const row = `[data-device="${id}"]`
    stationAction(deviceId, en.manage_device)
    browser("wait", form)
    assert.deepEqual(evaluate(`Array.from(document.querySelectorAll('${form} input'), input => input.name)`), [
      "remark",
      "timeoutSeconds"
    ])
    assert.equal(evaluate(`document.querySelector('${form} input[name=remark]').value`), stationLabel(deviceId))
    assert(evaluate(`!document.querySelector('${form} [role=switch]')`))
    const name = nativeSites.includes(deviceId) ? deviceId : stationLabel(deviceId)
    browser("fill", `${form} input[name=remark]`, name)
    browser("fill", `${form} input[name=timeoutSeconds]`, deviceId === west ? "60" : "45")
    if (deviceId === east) checkLayout("admin-printer-form")
    browser("click", `${form} button[type=submit]`)
    await until(
      () =>
        evaluate(
          `!document.querySelector('[role=dialog]') && document.querySelector('${row} strong').innerText === ${JSON.stringify(name)} && document.querySelector('${row}').innerText.includes('${en.paused}')`
        ),
      "Saving settings changed printer availability"
    )
    stationAction(deviceId, en.enable)
    await until(
      () => evaluate(`document.querySelector('${row}').innerText.includes('${en.printer_enabled}')`),
      "Printer approval failed"
    )
  }
  checkLayout("admin")
  browser("set", "viewport", "360", "780")
  checkLayout("admin-mobile")
  await checkStationControls(new URL(url).hash.slice(8))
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
  waitAction(en.new_code)
  browser("set", "viewport", "1280", "800")
  await configureRestrictedCode()
  signOut()
  await text(en.signin)
  assert.equal((await fetch(`${origin}/api/admin`)).status, 401)
  return url as string
}

async function configureRestrictedCode() {
  const printer = ".code-form #printerId"
  const mode = ".code-form #colorMode"
  const trigger = `[aria-label="${en.actions.replace("{name}", "West")}"]`
  const close = () => until(() => evaluate("!document.querySelector('[role=dialog]')"), "QR settings did not save")
  const action = async (label: string) => {
    browser("click", trigger)
    browser("wait", "[role=menu]")
    click(label)
    await menuClosed()
  }
  await publish(west, true)
  await publish(east, false)
  click(en.new_code)
  browser("wait", printer)
  browser("fill", ".code-form input[name=name]", "West")
  chooseOption(printer, targets.get(east)!)
  assert.equal(evaluate(`document.querySelector('${mode}').innerText`), en.mode_mono)
  browser("click", mode)
  browser("wait", "[role=listbox]")
  assert(evaluate(`!!document.querySelector('[role=option][data-value=color][aria-disabled=true]')`))
  assert(evaluate(`!!document.querySelector('[role=option][data-value=mono] .lucide-check')`))
  browser("screenshot", resolve(folder, "admin-code-select.png"))
  browser("press", "Escape")
  assert(evaluate(`!!document.querySelector('.code-form') && !document.querySelector('[role=listbox]')`))
  chooseOption(printer, targets.get(west)!)
  chooseOption(mode, "color")
  browser("click", "#expiresAt")
  browser("wait", "[role=grid] [data-today] button")
  browser("click", "[role=grid] [data-today] button")
  browser("press", "Escape")
  await text(en.invalid_expiry)
  assert(evaluate("document.querySelector('.code-form button[type=submit]').disabled"))
  browser("click", "#expiresAt")
  browser("wait", "[role=grid] [data-selected] button")
  browser("focus", "[role=grid] [data-selected] button")
  browser("press", "ArrowRight")
  browser("press", "Enter")
  const day = evaluate("document.querySelector('[role=grid] [data-selected]').dataset.day")
  chooseOption(`[role=combobox][aria-label="${en.hour}"]`, "9")
  chooseOption(`[role=combobox][aria-label="${en.minute}"]`, "5")
  checkLayout("admin-date")
  click(en.step_done)
  const expiry = evaluate(`new Date('${day}T09:05').toISOString()`)
  checkLayout("admin-code-color")
  browser("click", ".code-form button[type=submit]")
  await close()
  await text(`West desk · ${en.mode_color}`)
  await action(en.disable)
  await text(en.paused)
  await action(en.enable)
  await until(() => evaluate(`!document.body.innerText.includes('${en.paused}')`), "QR code was not re-enabled")
  const [code] = await database`SELECT * FROM access_codes WHERE name='West'`
  assert.equal(code.printer_id, targets.get(west))
  assert.equal(code.color_mode, "color")
  assert(code.enabled)
  assert.equal(code.expires_at.toISOString(), expiry)
  const invalid = (printerId: string) =>
    evaluate(`fetch('/api/admin/codes', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Invalid', enabled: true, startsAt: new Date().toISOString(), expiresAt: null,
      printerId: '${printerId}', colorMode: 'color' })
  }).then(response => response.status)`)
  assert.equal(invalid(crypto.randomUUID()), 409)
  assert.equal(invalid(targets.get(east)!), 409)
  browser("set", "viewport", "360", "780")
  await action(en.edit)
  browser("wait", printer)
  assert(evaluate(`document.querySelector('${printer}').innerText.startsWith("West desk")`))
  assert.equal(evaluate(`document.querySelector('${mode}').innerText`), en.mode_color)
  chooseOption(mode, "mono")
  browser("click", "#expiresAt")
  browser("wait", "[role=grid] [data-selected]")
  assert.equal(evaluate("document.querySelector('[role=grid] [data-selected]').dataset.day"), day)
  checkLayout("admin-date-mobile")
  click(en.clear_expiry)
  assert.equal(evaluate("document.querySelector('#expiresAt').innerText"), en.forever)
  checkLayout("admin-code-mono-mobile")
  browser("click", ".code-form button[type=submit]")
  await close()
  assert.equal((await database`SELECT expires_at FROM access_codes WHERE id=${code.id}`)[0].expires_at, null)
  await text(`West desk · ${en.mode_mono}`)
  checkLayout("admin-code-scope-mobile")
  browser("set", "viewport", "1280", "800")
  console.log("PASS QR printer, color, local date and time selection, validation, edit and toggle")
}

async function checkNoPrinters(view: "upload" | "preview") {
  await text(en.offline)
  assert.equal(
    evaluate(`document.querySelector('.desk').textContent.split(${JSON.stringify(en.offline)}).length - 1`),
    1
  )
  assert.equal(evaluate("document.querySelector('output#destination')?.innerText"), en.offline)
  assert(!evaluate("!!document.querySelector('.desk .status, .desk .error, #destination[role=combobox]')"))
  if (view === "preview")
    assert(
      evaluate("document.querySelector('.send button').disabled && !!document.querySelector('.xp-document canvas')")
    )
  checkLayout(`${view}-offline`)
  browser("set", "viewport", "360", "780")
  if (view === "preview") {
    await openSettings()
    assert.equal(evaluate("document.querySelector('output#destination')?.innerText"), en.offline)
  }
  checkLayout(`${view}-offline-mobile`)
  browser("set", "viewport", "1280", "800")
}

async function checkPrintPolicy() {
  const [{ id }] = await database`SELECT id FROM access_codes WHERE name='West'`
  const headers = { "x-print-access": id }
  const read = async (): Promise<Access> => (await fetch(origin + "/api/access", { headers })).json()
  const access = await read()
  assert(access.fixedPrinter)
  assert.deepEqual(access.printers, [{ id: targets.get(west), name: "West desk", duplex: false, color: false }])
  await database`UPDATE printers SET enabled=false WHERE device_id=${stationId(west)}`
  assert.deepEqual((await read()).printers, [])
  await database`UPDATE printers SET enabled=true, seen=now()-interval '2 minutes' WHERE device_id=${stationId(west)}`
  assert.deepEqual((await read()).printers, [])
  browser("open", `${origin}/#access=${id}`)
  waitAction(en.choose)
  await checkNoPrinters("upload")
  await publish(west, true)
  await text(`West desk · ${en.mono}`)
  assert.equal(
    evaluate("document.querySelector('.intake-title .status')?.innerText"),
    en.online.replace("{count}", "1")
  )
  assert(!evaluate("!!document.querySelector('#destination[role=combobox]')"))
  browser("upload", "#file", resolve(folder, "test.docx"))
  await until(() => radioState(en.color, "disabled") && radioState(en.mono, "checked"), "Monochrome policy missing")
  checkLayout("print-fixed-mono")
  const verify = async () => {
    browser("upload", "#file", resolve(folder, "pages.pdf"))
    await until(() => evaluate("!!document.querySelector('cap-widget')?.shadowRoot"), "Missing Cap")
    browser("click", "cap-widget")
    await until(
      () => evaluate("document.querySelector('.send button')?.disabled === false"),
      "Cap failed for restricted code"
    )
    return evaluate("document.querySelector('cap-widget').token")
  }
  const submit = (token: string, client: string, color: boolean) =>
    fetch(origin + "/api/jobs", {
      method: "POST",
      body: Bun.file(resolve(folder, "pages.pdf")),
      headers: {
        ...headers,
        "content-type": "application/pdf",
        "x-printer-id": targets.get(client)!,
        "x-cap-token": token,
        "idempotency-key": crypto.randomUUID(),
        "x-print-settings": JSON.stringify({
          kind: "docx",
          color,
          duplex: false,
          copies: 1,
          margin: 0,
          paper: "A4",
          orientation: "portrait"
        })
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
    await tx`SELECT pg_advisory_xact_lock(782816, hashtext(${stationId(west)}))`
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
  await until(
    () => evaluate("!!document.querySelector('#destination[role=combobox]')"),
    "Printer policy did not refresh"
  )
  assert(evaluate("!!document.querySelector('.xp-document canvas')"))
  const allowed = await read()
  assert(!allowed.fixedPrinter)
  assert(allowed.printers.some(item => item.id === targets.get(west)))
  assert(allowed.printers.every(item => item.color && item.id !== targets.get(east)))
  chooseOption("#destination", targets.get(west)!)
  await database`UPDATE printers SET enabled=false WHERE color`
  await checkNoPrinters("preview")
  await database`UPDATE printers SET enabled=true WHERE color`
  await publish(west, true)
  await until(
    () => evaluate("document.querySelector('#destination[role=combobox]')?.innerText.startsWith('West desk')"),
    "Selected printer did not recover"
  )
  assert(
    evaluate(
      "!!document.querySelector('.settings-title .status.good') && !!document.querySelector('.xp-document canvas')"
    )
  )
  console.log("PASS single offline message and automatic printer recovery on upload and preview")
  browser("upload", "#file", resolve(folder, "test.docx"))
  await until(() => radioState(en.mono, "disabled") && radioState(en.color, "checked"), "Color policy missing")
  await restricted(await submit(await verify(), west, false))
  await verify()
  browser("click", ".send button")
  await until(() => evaluate("!!document.querySelector('.result strong')"), "Missing color PDF reference")
  const [job] = await database`SELECT id, target, settings FROM print_jobs WHERE access=${id}`
  assert.equal(job.target, targets.get(west))
  assert.equal(job.settings.kind, "pdf")
  assert.equal(job.settings.color, true)
  await printNext(west, job.id)
  await printed()
  evaluate("sessionStorage.removeItem('access')")
  await publish(east, false)
  await publish(west, true)
  console.log("PASS QR restrictions, offline binding, live policy change during upload and color-only PDF")
}

async function checkCodeDeletion() {
  const [{ access, id }] = await database`SELECT access, print_jobs.id FROM print_jobs
    JOIN access_codes ON access_codes.id=print_jobs.access WHERE access_codes.name='West'`
  const path = `/api/admin/codes/${access}`
  const trigger = `[aria-label="${en.actions.replace("{name}", "West")}"]`
  const begin = async () => {
    browser("click", trigger)
    browser("wait", "[role=menu]")
    click(en.delete_code)
    await menuClosed()
    await text(en.delete_code_title.replace("{name}", "West"))
    assert.equal(evaluate("document.activeElement.getAttribute('aria-label')"), en.cancel)
  }
  const accessStatus = async () =>
    (await fetch(origin + "/api/access", { headers: { "x-print-access": access } })).status
  assert.equal((await fetch(origin + path, { method: "DELETE" })).status, 401)
  await begin()
  checkLayout("admin-delete-mobile")
  click(en.cancel)
  await until(() => evaluate(`document.activeElement.matches('${trigger}')`), "Cancel did not restore menu focus")
  assert.equal(await accessStatus(), 200)
  await begin()
  click(en.delete_code)
  await until(
    () => evaluate(`!document.querySelector('${trigger}') && !document.querySelector('[role=dialog]')`),
    "QR code still listed"
  )
  assert.equal(await accessStatus(), 403)
  await checkReplay(access, id, true)
  assert.equal((await database`SELECT state FROM print_jobs WHERE id=${id}`)[0].state, "completed")
  for (const method of ["PATCH", "PUT", "DELETE"]) {
    const body =
      method === "PUT"
        ? {
            enabled: true,
            name: "West",
            printerId: null,
            colorMode: "both",
            startsAt: new Date().toISOString(),
            expiresAt: null
          }
        : { enabled: true }
    assert.equal(
      evaluate(`fetch('${path}', { method: '${method}', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(${JSON.stringify(body)}) }).then(response => response.status)`),
      404
    )
  }
  assert.equal(await accessStatus(), 403)
  assert(
    evaluate(`fetch('/api/admin').then(response => response.json()).then(({codes}) =>
    codes.some(code => code.name === 'E2E') && !codes.some(code => code.id === '${access}'))`)
  )
  console.log("PASS QR deletion, cancel, admin access, revoked links, stale updates and job history")
}

async function checkAdminQueue(id: string, state: "queued" | "review" = "queued") {
  const previous = evaluate("location.href")
  browser("open", origin + "/admin")
  await text(en.signin)
  await submitLogin()
  waitAction(en.new_code)
  if (state === "queued") {
    await checkCodeDeletion()
    section("printers")
    stationAction(east, en.delete_printer)
    await text(en.delete_printer_warning)
    click(en.delete_printer)
    await text(en.device_busy)
    click(en.cancel)
    await until(() => evaluate("!document.querySelector('[role=dialog]')"), "Busy station dialog did not close")
    assert((await publish(east, false)).ok)
  }
  section("queue")
  await text(id)
  const active: JobRecord[] = evaluate(`fetch('/api/admin').then(response => response.json()).then(data => data.jobs)`)
  assert.deepEqual(
    active.map(job => job.id),
    (await database`SELECT id FROM print_jobs WHERE state NOT IN ('completed','failed') ORDER BY seq`).map(
      job => job.id
    )
  )
  assert(active.every(job => !job.finishedAt && job.client.ip === "127.0.0.1"))
  const menu = `[data-job="${id}"] [aria-haspopup=menu]`
  if (state === "review") {
    openMenu(menu, [en.job_details, en.doc_preview, en.confirm, en.retry, en.stop])
    checkLayout("admin-review-menu")
    click(en.retry)
    await menuClosed()
  } else {
    checkLayout("admin-queue-mobile")
    openMenu(menu, [en.job_details, en.doc_preview, en.stop])
    click(en.job_details)
    await text(en.mac_unavailable)
    checkLayout("admin-details-mobile")
    browser("press", "Escape")
    await until(() => evaluate("!document.querySelector('[role=dialog]')"), "Details did not close")
    browser("set", "viewport", "1280", "800")
    checkLayout("admin-active-queue")
    openMenu(menu, [en.job_details, en.doc_preview, en.stop])
    click(en.doc_preview)
    await until(() => evaluate("!!document.querySelector('.job-preview canvas')"), "Queue preview did not render")
    checkLayout("admin-preview")
    browser("press", "Escape")
    await until(() => evaluate("!document.querySelector('[role=dialog]')"), "Preview did not close")
    section("history")
    await text(id)
    checkLayout("admin-history")
    section("queue")
    browser("set", "viewport", "390", "844")
    openMenu(menu, [en.job_details, en.doc_preview, en.stop])
    click(en.stop)
  }
  await text(en.warning)
  browser("press", "Escape")
  await until(() => evaluate("!document.querySelector('[role=dialog]')"), "Confirmation did not close")
  assert.equal((await database`SELECT state FROM print_jobs WHERE id=${id}`)[0].state, state)
  if (state === "review") {
    openMenu(menu, [en.job_details, en.doc_preview, en.confirm, en.retry, en.stop])
    click(en.retry)
    await menuClosed()
    await text(en.warning)
    click(en.retry)
    await until(() => evaluate("!document.querySelector('[role=dialog]')"), "Retry did not close")
    assert.equal((await database`SELECT state FROM print_jobs WHERE id=${id}`)[0].state, "queued")
    const attempt = active.find(job => job.id === id)!.attempt
    assert.equal(
      evaluate(`fetch('/api/admin/resolve', {method:'POST',
      body: JSON.stringify({ id:'${id}', attempt:${attempt}, from:'review', state:'failed' }) }).then(result => result.status)`),
      409
    )
  }
  signOut()
  await text(en.signin)
  browser("open", previous)
  await lookupJob(new URL(previous).searchParams.get("id")!)
}

async function checkAccessWindow(access: string) {
  const headers = { "x-print-access": access, "idempotency-key": crypto.randomUUID() }
  async function denied() {
    for (const [path, method] of [
      ["access", "GET"],
      ["jobs", "POST"]
    ]) {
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
  await database`UPDATE printers SET seen=now()-interval '50 seconds' WHERE device_id IN (${stationId(east)},${stationId(west)})`
  const list = await available()
  assert(!list.some((item: { id: string }) => item.id === targets.get(east)))
  assert(list.some((item: { id: string }) => item.id === targets.get(west)))
  assert((await publish(east, false)).ok)
  assert((await publish(west, true)).ok)
  const online = new Set((await available()).map((printer: { id: string }) => printer.id))
  for (const [site, id] of targets) assert(online.has(id), `Missing heartbeat from ${site}`)
  assert.equal(online.size, targets.size)
  console.log("PASS printer authorization and independent health timeouts")
  const unverified = await fetch(origin + "/api/jobs", { method: "POST", headers })
  assert.equal(unverified.status, 403)
  assert.equal((await unverified.json()).error, "captcha")
  console.log("PASS scheduled and expired QR codes, required Cap verification")
}

async function checkReplay(access: string, id: string, revoked: boolean) {
  const [{ submission, client, target, settings, object_key }] = await database`SELECT * FROM print_jobs WHERE id=${id}`
  const headers = { "x-print-access": access, "idempotency-key": submission }
  const response = await fetch(origin + "/api/submission", { headers })
  assert.equal(response.status, revoked ? 403 : 200)
  assert.deepEqual(await response.json(), revoked ? { error: "expired" } : { id })
  if (!revoked) {
    const pdf = await storage.file(object_key).arrayBuffer()
    const retry = (printer = target, options = settings, body = pdf) =>
      fetch(origin + "/api/jobs", {
        method: "POST",
        body,
        headers: {
          ...headers,
          "content-type": "application/pdf",
          "x-printer-id": printer,
          "x-print-settings": JSON.stringify(options)
        }
      })
    assert.deepEqual(await (await retry()).json(), { id })
    for (const result of await Promise.all([
      retry(targets.get(west)),
      retry(target, { ...settings, paper: "A5" }),
      retry(target, settings, pdf.slice(0, -1))
    ])) {
      assert.equal(result.status, 409)
      assert.deepEqual(await result.json(), { error: "submission_conflict" })
    }
  }
  const [row] = await database`SELECT count(*)::int AS total FROM print_jobs WHERE submission=${submission}`
  assert.equal(row.total, 1)
  assert.deepEqual((await database`SELECT client FROM print_jobs WHERE id=${id}`)[0].client, client)
  assert.equal((await fetch(`${origin}/api/admin/jobs`)).status, 401)
  assert.equal((await fetch(`${origin}/api/admin/jobs/${id}`)).status, 401)
  assert.equal((await fetch(`${origin}/api/admin/jobs/${id}/pdf`)).status, 401)
  assert.equal((await fetch(`${origin}/api/jobs/${id}`)).status, 403)
}

async function checkRateLimit(id: string) {
  browser("open", `${origin}/jobs?id=${id}`)
  const token = await verifyForm()
  for (let attempt = 0; attempt < 31; attempt++) {
    const response = await fetch(origin + "/api/jobs", { method: "POST" })
    if (response.status === 429) {
      assert.equal((await response.json()).error, "rate")
      const status = await fetch(`${origin}/api/jobs/${id}`, { headers: { "X-Cap-Token": token } })
      assert.equal(status.status, 200)
      assert.equal((await status.json()).id, id)
      console.log("PASS submission throttling leaves job lookup available")
      return
    }
    assert.equal(response.status, 403)
  }
  assert.fail("Submission rate limit did not activate")
}

async function send(
  file: string,
  kind: string,
  deviceId = kind === "docx" ? west : east,
  interruption?: "lost" | "stalled" | "quota"
) {
  const select = (client: string) => chooseOption("#destination", targets.get(client)!)
  if (nativeSites.includes(deviceId)) {
    const mode = deviceId === "South" ? en.color : en.mono
    await text(`${deviceId} · ${mode}`)
    assert(evaluate("!!document.querySelector('output#destination')"))
  } else {
    assert((await publish(east, false)).ok)
    assert((await publish(west, true)).ok)
    const online = en.online.replace("{count}", String(targets.size))
    try {
      await text(online)
    } catch (error) {
      console.error(
        await database`SELECT name, ready, enabled, timeout_seconds, now() - seen AS last_report FROM printers`
      )
      throw error
    }
    select(kind === "docx" ? east : deviceId)
  }
  browser("upload", "#file", resolve(file))
  if (evaluate("innerWidth <= 840")) await openSettings()
  const summary = (pages: number) => en.summary.replace("{pages}", String(pages)).replace("{copies}", "1")
  await until(
    () =>
      evaluate(
        `!!document.querySelector('.xp-document canvas') && document.querySelector('.send').innerText.includes(${JSON.stringify(summary(kind === "pdf" ? 3 : 1))})`
      ),
    "Preview failed"
  )
  assert.equal(evaluate("!!document.querySelector('#copies')"), kind === "docx")
  assert.equal(evaluate("!!document.querySelector('.page-margins')"), kind === "docx")
  assert.equal(evaluate("!!document.querySelector('#position')"), kind !== "docx")
  if (kind === "image" || deviceId === "North") {
    chooseOption("#position", "top-center")
    browser("fill", "#print-scale", "80")
  }
  if (kind === "image") {
    await until(
      () =>
        evaluate(`(() => {
          const sheet = document.querySelector('.xp-paper').getBoundingClientRect()
          const image = document.querySelector('.xp-paper canvas').getBoundingClientRect()
          return Math.abs(image.top - sheet.top) < 1 && Math.abs(image.width / sheet.width - .8) < .001 &&
            Math.abs(image.left - sheet.left - sheet.width * .1) < 1
        })()`),
      "Image preview did not move to the top center at 80% scale"
    )
  }
  if (kind === "pdf") {
    click(en.custom)
    browser("fill", ".range-input input", "2-4")
    await text(en.bad_range)
    browser("fill", ".range-input input", "1,3")
    click(en.all)
    await until(
      () => evaluate("document.querySelector('.range-input').offsetHeight === 0"),
      "Custom page range did not collapse"
    )
    click(en.custom)
    assert.equal(evaluate("document.querySelector('.range-input input').value"), "1,3")
    click(en.landscape)
    await text(summary(2))
  }
  if (kind === "docx") {
    await insertPageBreak()
    setCustomMargins()
    await text(summary(2))
    const disabled = (name: string) => radioState(name, "disabled")
    assert.equal(disabled(en.color), true)
    assert.equal(disabled(en.double), false)
    select(west)
    await until(() => !disabled(en.color) && !disabled(en.double), "Capabilities not refreshed")
    click(en.color)
    assert.equal(disabled(en.double), false)
    click(en.more_copies)
    click(en.fewer_copies)
    assert.equal(evaluate("document.querySelector('#copies').value"), "1")
    click(en.more_copies)
    assert.equal(evaluate("document.querySelector('#copies').value"), "2")
  }
  await until(() => evaluate("!!document.querySelector('cap-widget')?.shadowRoot"), "Missing Cap")
  assert(
    evaluate(
      "document.querySelector('cap-widget').shadowRoot.querySelector('.captcha').getBoundingClientRect().width > 220"
    ),
    "Verification control too narrow"
  )
  browser("click", "cap-widget")
  await until(() => evaluate("!document.querySelector('.send button').disabled"), "Cap failed")
  checkLayout(nativeSites.includes(deviceId) ? `${kind}-${deviceId}` : kind)
  if (kind === "docx") {
    assert(evaluate("document.querySelector('.send button').getBoundingClientRect().bottom <= innerHeight"))
    browser("set", "media", "dark")
    await checkTheme("dark")
    assert.equal(evaluate("document.querySelector('#copies').value"), "2")
    assert(evaluate("document.querySelector('#destination').innerText.startsWith('West desk')"))
    assert(evaluate(`document.querySelector("cap-widget").token && !document.querySelector(".send button").disabled`))
    assert.equal(
      evaluate("getComputedStyle(document.querySelector('.xp-editor canvas')).backgroundColor"),
      "rgb(255, 255, 255)"
    )
    checkLayout("docx-dark")
    browser("set", "viewport", "360", "780")
    checkLayout("docx-mobile")
    await openSettings()
    checkLayout("docx-mobile-print")
    assert.equal(evaluate("document.querySelector('#margin-left').value"), String(customMargins.left))
    browser("click", ".print-close")
    await openSettings()
    assert(evaluate(`document.querySelector('cap-widget').token && !document.querySelector('.send button').disabled`))
    assert.equal(evaluate("document.querySelector('#copies').value"), "2")
    browser("set", "viewport", "1280", "800")
    browser("set", "media")
  }
  if (!nativeSites.includes(deviceId)) assert((await publish(deviceId, deviceId === west)).ok)
  if (interruption === "quota") {
    evaluate(`(() => {
      const write = Storage.prototype.setItem
      Storage.prototype.setItem = function (key, value) {
        if (this === localStorage && key.startsWith("job-submission:")) {
          Storage.prototype.setItem = write
          throw new DOMException("Storage full", "QuotaExceededError")
        }
        return write.call(this, key, value)
      }
    })()`)
  } else if (interruption) {
    evaluate(`(() => {
      const send = window.fetch
      const stalled = ${interruption === "stalled"}
      window.fetch = async (url, init) => {
        if (!stalled && url === "/api/submission") throw new TypeError("offline")
        const response = await send(url, init)
        if (url === "/api/jobs" && init?.method === "POST" && response.ok) {
          window.interruptedKey = init.headers["Idempotency-Key"]
          if (stalled) {
            window.fetch = send
            return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)))
          }
          throw new TypeError("connection lost")
        }
        return response
      }
    })()`)
  }
  browser("click", ".send button")
  if (interruption === "lost" || interruption === "stalled") {
    if (interruption === "lost") await text(en.network)
    else await until(() => evaluate("!!window.interruptedKey"), "Missing POST response")
    const key = evaluate("window.interruptedKey")
    assert(key && evaluate("Object.values(localStorage).includes(window.interruptedKey)"))
    const rows = await database`SELECT id FROM print_jobs WHERE submission=${key}`
    assert.equal(rows.length, 1)
    if (interruption === "lost") browser("reload")
    await text(en.submission_found, 100)
    assert(!evaluate("!!document.querySelector('#file')"))
    if (interruption === "lost") {
      click(en.submission_new)
      waitAction(en.choose)
      assert.equal(evaluate(`localStorage.getItem("job-submission:${rows[0].id}")`), key)
      browser("open", `${origin}/jobs?id=${rows[0].id}`)
    } else {
      click(`${en.track} · ${rows[0].id}`)
    }
    await lookupJob(rows[0].id)
    assert.equal((await database`SELECT id FROM print_jobs WHERE submission=${key}`).length, 1)
    console.log(`PASS ${interruption} POST response and recovery of the original job`)
  }
  await until(() => evaluate("!!document.querySelector('.result strong')"), "Missing job number")
  const id = evaluate("document.querySelector('.result strong').innerText")
  assert.match(id, /^[A-F0-9]{16}$/)
  const [row] = await database`SELECT * FROM print_jobs WHERE id=${id}`
  assert.equal(row.device_id, stationId(deviceId))
  assert.equal(row.target, targets.get(deviceId))
  if (row.state === "queued") {
    const store = interruption === "quota" ? "sessionStorage" : "localStorage"
    assert.equal(evaluate(`${store}.getItem("job-submission:${id}")`), row.submission)
  }
  assert.equal(row.client.userAgent, evaluate("navigator.userAgent"))
  assert.equal(row.client.timeZone, evaluate("Intl.DateTimeFormat().resolvedOptions().timeZone"))
  const bytes = await storage.file(row.object_key).arrayBuffer()
  if (kind === "docx") {
    const output = resolve(folder, "docx-output.pdf")
    await Bun.write(output, bytes)
    await checkEmbeddedFonts(output)
  }
  const pdf = await PDFDocument.load(bytes)
  assert.equal(pdf.getPageCount(), kind === "image" ? 1 : 2)
  assert.equal(row.settings.copies, kind === "docx" ? 2 : 1)
  if (kind === "image" || deviceId === "North")
    assert.deepEqual(row.settings.layout, { horizontal: "center", vertical: "top", scale: 80 })
  assert.deepEqual(row.settings.margin, kind === "docx" ? customMargins : 0)
  assert.equal(row.settings.color, kind === "docx" || deviceId === "South")
  assert.equal(pdf.getPage(0).getWidth() > pdf.getPage(0).getHeight(), kind === "pdf")
  console.log(`PASS ${kind} → Cap → RustFS, ${pdf.getPageCount()} pages, ${id}`)
  return id as string
}

async function checkQueue(ids: string[]) {
  await publish(east, false)
  await publish(west, true)
  const claim = async (deviceId: string) => (await (await requestClaim(deviceId)).json()).job
  assert.equal((await requestClaim("unregistered")).status, 401)
  await database`UPDATE printers SET enabled=false WHERE device_id=${stationId(east)}`
  assert.equal(await claim(east), null)
  await publish(east, false)
  assert.equal(await claim(east), null)
  await database`UPDATE printers SET enabled=true WHERE device_id=${stationId(east)}`
  type Claim = { id: string; printer: string; url: string; sha256: string; lease: string }
  let parallel: Claim | undefined
  for (const [index, id] of ids.entries()) {
    const deviceId = index === 1 ? west : east
    const pending = () => claim(deviceId)
    const claims: Claim[] =
      index === 1 && parallel ? [parallel] : (await Promise.all([pending(), pending(), pending()])).filter(Boolean)
    assert.equal(claims.length, 1)
    let [job] = claims
    assert.equal(job.id, id)
    assert.equal(job.printer, simulatorName)
    if (!index) {
      parallel = await claim(west)
      assert.equal(parallel?.id, ids[1])
      assert.equal((await device("event", { deviceId: west, id, lease: job.lease, state: "printing" })).status, 409)
      const forged = { deviceId: east, id, lease: job.lease, state: "printing" }
      assert.equal((await device("event", forged, tokens.get(west))).status, 401)
      const socket = socketFor(tokens.get(west)!)
      await until(() => socket.readyState === WebSocket.OPEN, "Missing test socket")
      socket.send(JSON.stringify(forged))
      await until(() => socket.readyState === WebSocket.CLOSED, "Cross-device event was not rejected")
      assert.equal((await database`SELECT state FROM print_jobs WHERE id=${id}`)[0].state, "leased")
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
    if (index === 1) {
      assert((await event("printing")).ok)
      assert.equal((await event("retry")).status, 409)
      server.kill()
      await server.exited
      server = launchTestServer()
      await ready()
      await publish(west, true)
      assert((await event("renew")).ok)
      assert.equal(await pending(), null)
      await database`UPDATE print_jobs SET lease_limit=now()+interval '0.1 second' WHERE id=${id}`
      assert((await event("renew")).ok)
      await Bun.sleep(5200)
      assert.equal((await database`SELECT state FROM print_jobs WHERE id=${id}`)[0].state, "review")
      assert.equal(await pending(), null)
      await checkAdminQueue(id, "review")
    } else {
      assert((await event("retry")).ok)
    }
    const lease = await printNext(deviceId, id)
    assert.equal((await event("completed")).status, 409)
    const [finished] = await database`SELECT finished_at::text FROM print_jobs WHERE id=${id}`
    assert(finished.finished_at)
    assert((await device("event", { id, deviceId, lease, state: "completed" })).ok)
    assert.equal(
      (await database`SELECT finished_at::text FROM print_jobs WHERE id=${id}`)[0].finished_at,
      finished.finished_at
    )
  }
  assert.deepEqual(
    (await readdir(resolve(stationFolder(east), "output"))).sort(),
    [`${ids[0]}.pdf`, `${ids[2]}.pdf`].sort()
  )
  console.log("PASS virtual PDF, DOCX and image output, FIFO, exclusive claims, stale lease, admin retry and replay")
}

async function checkManagedDuplex() {
  await submitLogin()
  waitAction(en.new_code)
  const site = "North"
  const station = create("devices", { remark: site })
  tokens.set(site, station.token)
  const client = launch(site)
  clients.push(client)
  await client.ui.connect(site, false, windowsQueues ? undefined : station.token)
  const [target] = await database`UPDATE printers SET enabled=true WHERE device_id=${station.id} RETURNING id,duplex`
  assert(target)
  const link = crypto.randomUUID()
  await database`INSERT INTO access_codes (id, name, enabled, starts_at, printer_id, color_mode)
    VALUES (${link}, 'Duplex test', true, now(), ${target.id}, 'mono')`
  const preview = async (path: string) => {
    browser("open", "about:blank")
    browser("open", `${origin}/#access=${link}`)
    waitAction(en.choose)
    browser("upload", "#file", path)
    browser("wait", ".xp-paper canvas")
  }
  await preview(resolve(folder, "pages.pdf"))
  const count = (n: number) => text(en.summary.replace("{pages}", String(n)).replace("{copies}", "1"))
  chooseOption("#subset", "odd")
  await count(2)
  chooseOption("#subset", "even")
  await count(1)
  chooseOption("#subset", "all")
  await count(3)
  click(en.double)
  await text(en.managed_hint)
  assert.equal(evaluate("document.querySelector('#feed-order').innerText.trim()"), en.last_first)
  checkLayout("duplex-settings")
  browser("click", "cap-widget")
  await until(() => evaluate("!document.querySelector('.send button').disabled"), "Verification failed")
  browser("click", ".send button")
  await text(en.reload_confirm, 110)
  const id = evaluate("document.querySelector('.result strong').innerText")
  const [held] = await database`SELECT * FROM print_jobs WHERE id=${id}`
  assert.equal(held.state, "awaiting_reload")
  assert(!held.settings.duplex && held.settings.manualDuplex && !held.finished_at && !held.lease && !held.deadline)
  assert.equal(held.attempt, 1)
  const front = resolve(folder, unique + "-front.pdf")
  const back = resolve(folder, unique + "-back.pdf")
  const capture = async (path: string, pass: string, pages = 2) => {
    const file = Bun.file(windowsQueues ? client.output : simulationOutput(site, pass))
    const bytes = await file.arrayBuffer()
    assert.equal((await PDFDocument.load(bytes)).getPageCount(), pages)
    await Bun.write(path, bytes)
  }
  await capture(front, id)
  const removeFile = () => evaluate(`fetch("/api/admin/jobs/${id}/pdf",{method:"DELETE"}).then(r=>r.status)`)
  assert.equal(removeFile(), 409)
  const [stored] = evaluate("fetch('/api/admin/storage').then(r=>r.json())")
  const sizes = await Promise.all(
    [held.object_key, held.front_key, held.back_key].map(async key => (await storage.file(key).stat()).size)
  )
  assert.equal(stored.bytes, sizes[0])
  assert.equal(
    stored.storedBytes,
    sizes.reduce((sum, n) => sum + n, 0)
  )
  if (!windowsQueues) {
    // A restart must leave both PDFs live and the waiting state intact.
    server.kill()
    await server.exited
    server = launchTestServer()
    await ready()
    browser("open", `${origin}/jobs?id=${id}`)
    await lookupJob(id)
    await text(en.reload_confirm)
  }
  browser("set", "viewport", "360", "780")
  checkLayout("reload-paper")
  shot("reload-paper")
  browser("set", "viewport", "1280", "800")
  click(en.reload_confirm)
  await printed()
  await capture(back, id + "-1")
  const [done] = await database`SELECT * FROM print_jobs WHERE id=${id}`
  assert(done.back_side && done.finished_at && done.reprint === 1 && done.attempt === 2)
  const journal = readStationDatabase(client.sqlite)
  try {
    const records = journal
      .query("SELECT reprint, receipt, pdf_sha256 FROM outbox WHERE job=? ORDER BY reprint")
      .all(id)
    if (windowsQueues)
      assert.equal(
        journal.query("SELECT DISTINCT spooler_job_id FROM outbox WHERE job=? AND spooler_job_id IS NOT NULL").all(id)
          .length,
        2
      )
    for (const [index, key] of [held.front_key, held.back_key].entries()) {
      const bytes = await storage.file(key).arrayBuffer()
      assert.deepEqual(records[index], {
        reprint: index,
        receipt: "accepted",
        pdf_sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
      })
    }
    assert.equal(records.length, 2)
  } finally {
    journal.close()
  }
  // Read the actual output back in the browser. The fixture has a different black square on each page.
  const verifyPages = async (path: string, expected: number[]) => {
    await preview(path)
    for (const [index, number] of expected.entries()) {
      if (index) browser("click", `button[aria-label="${en.doc_next}"]`)
      await until(
        () =>
          evaluate(`(() => {
        const c = document.querySelector('.xp-paper canvas')
        if (!c || !c.width) return false
        const ctx = c.getContext("2d")
        return [1,2,3].every(n => (ctx.getImageData(c.width*(120*n+50)/595, c.height*.51,1,1).data[0] < 100) === (n === ${number}))
      })()`),
        "Incorrect sheet order or missing blank back on " + path
      )
    }
  }
  await verifyPages(front, [1, 3])
  await verifyPages(back, [0, 2])
  assert.equal(removeFile(), 200)
  for (const key of [held.front_key, held.back_key, held.object_key]) assert(!(await storage.file(key).exists()))
  for (const [subset, expected] of [
    ["odd", [1, 3]],
    ["even", [2]]
  ] as const) {
    await preview(resolve(folder, "pages.pdf"))
    chooseOption("#subset", subset)
    await count(expected.length)
    browser("click", "cap-widget")
    await until(() => evaluate("!document.querySelector('.send button').disabled"), "Verification failed")
    browser("click", ".send button")
    await printed()
    const ticket = evaluate("document.querySelector('.result strong').innerText")
    const path = resolve(folder, unique + "-" + subset + ".pdf")
    await capture(path, ticket, expected.length)
    await verifyPages(path, [...expected])
    console.log("PASS rendered", subset, "page selection", expected)
  }
  console.log(
    "PASS two simplex passes, sender confirmation, separate receipts and rendered sheet order",
    windowsQueues ? "Windows PDFium/GDI" : "simulator across restart"
  )
}

async function desktopPrint() {
  for (const client of clients) {
    const link = crypto.randomUUID()
    const mode = client.site === "South" ? "color" : "mono"
    await database`INSERT INTO access_codes (id, name, enabled, starts_at, printer_id, color_mode)
      VALUES (${link}, ${client.site + " lobby"}, true, now(), ${targets.get(client.site)!}, ${mode})`
    browser("open", `${origin}/#access=${link}`)
    waitAction(en.choose)
    const id = await send(resolve(folder, "pages.pdf"), "pdf", client.site)
    await printed()
    const [job] = await database`SELECT state,printer,device_id,access FROM print_jobs WHERE id=${id}`
    assert.equal(job.access, link)
    assert.equal(job.state, "completed")
    assert.equal(job.device_id, stationId(client.site))
    await client.ui.receipt(client.site, id, client.child.stdin)
    if (windowsQueues) assert(await Bun.file(client.output).exists())
    else await verifySimulation(client.site, id)
    if (client === clients[0]) {
      assert.equal(
        await Bun.file(windowsQueues ? clients[1].output : simulationOutput(clients[1].site, id)).exists(),
        false
      )
    }
    const result = readStationDatabase(client.sqlite)
    try {
      assert.deepEqual(
        result.query("SELECT language, theme FROM preferences").all(),
        client.site === "North" ? [{ language: "zh", theme: "dark" }] : []
      )
      assert.deepEqual(result.query("SELECT job, printer, receipt FROM outbox").all(), [
        { job: id, printer: job.printer, receipt: "accepted" }
      ])
    } finally {
      result.close()
    }
  }
  const { output, sqlite, profile } = clients[0]
  await stopClients()
  const [job] =
    await database`SELECT id, printer FROM print_jobs WHERE device_id=${stationId(profile.X_PRINTER_DEVICE_ID)}`
  const id = job.id
  const path = windowsQueues ? output : simulationOutput("North", id)
  const modified = Bun.file(path).lastModified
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
  const replay = Bun.spawn(
    [nativeExecutable, "--headless", "--once", windowsQueues ? "--virtual-printer" : "--simulate"],
    {
      env: { ...profile, X_PRINTER_OUTPUT: duplicate },
      stdout: "inherit",
      stderr: "inherit"
    }
  )
  assert.equal(await replay.exited, 0)
  assert.equal(await Bun.file(duplicate).exists(), false)
  assert.equal(Bun.file(path).lastModified, modified)
  const recovered = readStationDatabase(sqlite)
  try {
    assert.deepEqual(recovered.query("SELECT receipt FROM outbox").all(), [{ receipt: "accepted" }])
  } finally {
    recovered.close()
  }
  const restarted = launch("North", "en")
  clients.push(restarted)
  await restarted.ui.connect(restarted.site, true)
  await stopClients()
  browser("set", "viewport", "1280", "800")
  click(en.another)
  waitAction(en.choose)
  browser("upload", "#file", path)
  click(en.landscape)
  for (const fraction of [0.42, 0.58]) {
    await until(
      () =>
        evaluate(`(() => {
      const canvas = document.querySelector('.xp-paper canvas')
      if (!canvas) return false
      const context = canvas.getContext('2d')
      const pixel = (column, row) => context.getImageData(canvas.width * column, canvas.height * row, 1, 1).data[0]
      return pixel(${fraction}, .41) < 80 && pixel(.5, .41) > 200 && pixel(${1 - fraction}, .41) > 200
        && pixel(${fraction}, .51) > 200
    })()`),
      `Unexpected Windows page at ${fraction}`
    )
    if (fraction < 0.5) browser("click", `button[aria-label="${en.doc_next}"]`)
  }
  browser("screenshot", resolve(folder, "windows-output.png"))
  click(en.track)
  waitAction(en.check)
  console.log(
    `PASS two concurrent MyGo clients, ${windowsQueues ? "Windows" : "goprint"} routing, recovery and output → ${path}`
  )
}

async function checkFonts(address: string, site: string, link: string) {
  const missing = await fontCatalogue(resolve(folder, unique, "no-fonts"))
  assert.deepEqual(await (await missing("GET", "/api/fonts")).json(), [])
  const catalogue: FontInfo[] = await (await fetch(`${address}/api/fonts`)).json()
  assert(catalogue.every(font => /^\/api\/fonts\/[\da-f]+\.ttf$/.test(font.url)))
  assert.equal((await fetch(`${address}/api/fonts/fonts.json`)).status, 404)
  assert.equal((await fetch(`${address}/api/fonts`, { method: "POST" })).status, 405)
  browser("open", `${address}/#access=${link}`)
  browser("wait", ".intake-title")
  evaluate(`(() => {
    const original = window.fetch
    const gate = new Promise(resolve => window.releaseFonts = resolve)
    window.fontRequests = []
    window.printUploads = []
    window.fetch = async (resource, options) => {
      const path = new URL(resource, location.href).pathname
      if (path.endsWith('.ttf')) {
        window.fontRequests.push(path)
        await gate
      }
      if (options?.body instanceof Blob) window.printUploads.push([path, options.body.type])
      return original(resource, options)
    }
    return true
  })()`)
  const upload = async () => {
    browser("upload", "#file", resolve(folder, "fonts.docx"))
    await until(
      () => evaluate("window.fontRequests.length >= 4 && !!document.querySelector('.xp-editor canvas')"),
      "Fonts did not load concurrently"
    )
    assert.equal(evaluate("new Set(window.fontRequests).size"), 4)
  }
  await upload()
  browser("upload", "#file", resolve(folder, "pages.pdf"))
  browser("wait", ".xp-paper canvas")
  assert(evaluate("!document.querySelector('.xp-editor canvas') && !document.querySelector('.xp-editor').inert"))
  evaluate("window.fontRequests = []")
  await upload()
  assert(evaluate("document.querySelector('.send button').disabled && document.querySelector('.xp-editor').inert"))
  evaluate("window.releaseFonts()")
  browser("wait", ".xp-font-trigger")
  await until(
    () => evaluate("document.querySelectorAll('.xp-editor canvas[data-index]').length === 2"),
    "Expected two styled pages"
  )
  const requests = evaluate("window.fontRequests.length")
  assert.equal(requests, 4)
  assert.equal(
    evaluate(
      "Array.from(document.fonts).filter(face => face.family.toLowerCase().includes('liberation sans') && face.status === 'loaded').length"
    ),
    3
  )
  browser("click", ".xp-font-trigger")
  browser("fill", ".xp-font-menu input", "Liberation")
  browser("wait", ".xp-font-menu [role=menuitemradio]")
  assert.equal(evaluate("window.fontRequests.length"), requests)
  assert.equal(
    evaluate("document.querySelector('.xp-font-menu [role=menuitemradio]').innerText.trim()"),
    "Liberation Sans"
  )
  browser("press", "Escape")
  await menuClosed()
  click(en.custom)
  browser("fill", ".range-input input", "1")
  click(en.landscape)
  browser("click", "cap-widget")
  await until(() => evaluate("!document.querySelector('.send button').disabled"), "Font test Cap failed")
  browser("click", ".send button")
  await until(() => evaluate("!!document.querySelector('.result strong')"), "Cannot print selected styled page")
  const id = evaluate("document.querySelector('.result strong').innerText")
  assert.deepEqual(evaluate("window.printUploads"), [["/api/jobs", "application/pdf"]])
  await printNext(site, id, address)
  await printed()
  const { fonts, pdf } = await checkEmbeddedFonts(simulationOutput(site, id))
  assert.equal(pdf.getPageCount(), 1)
  assert(pdf.getPage(0).getWidth() > pdf.getPage(0).getHeight())
  assert.deepEqual(fonts.sort(), ["LiberationSans", "LiberationSansBoldItalic", "NotoSansSC"])
  assert(pdf.getPage(0).node.Resources()!.lookup(PDFName.XObject, PDFDict).keys().length > 0)
  console.log(
    "PASS replacement during parallel font loading, selected page, bold italic, mixed-width run, original image and PDF-only submission"
  )
}

async function checkLocalFonts() {
  evaluate(`(() => {
    const original = window.fetch
    window.fontRequests = []
    window.fetch = (resource, options) => {
      const path = new URL(resource, location.href).pathname
      if (path === '/api/fonts') return Promise.resolve(Response.json([]))
      if (path.endsWith('.ttf')) window.fontRequests.push(path)
      return original(resource, options)
    }
    window.queryLocalFonts = async () => { throw new DOMException('Denied', 'NotAllowedError') }
    return true
  })()`)
  browser("upload", "#file", resolve(folder, "test.docx"))
  browser("wait", ".xp-font-trigger")
  assert.equal(evaluate("window.fontRequests.length"), 2)
  browser("click", ".xp-font-trigger")
  click(en.doc_font_local)
  await text(en.doc_font_denied)
  browser("press", "Escape")
  await menuClosed()
  browser("click", ".xp-font-error button")
  browser("click", ".xp-editor canvas[data-index]")
  browser("click", `[aria-label="${en.doc_select_all}"]`)
  browser(
    "upload",
    ".xp-format input[accept*=ttf]",
    resolve("node_modules/pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf")
  )
  await until(
    () => evaluate("document.querySelector('.xp-font-trigger').innerText.trim() === 'Liberation Sans'"),
    "Local font was not applied"
  )
  assert.equal(evaluate("window.fontRequests.length"), 2)
  click(en.remove_file)
  console.log("PASS empty catalogue, bundled fallback, denied font permission and local TTF selection")
}

async function checkDocumentFamilies(address: string, site: string, link: string) {
  const catalogue: FontInfo[] = await (await fetch(`${address}/api/fonts`)).json()
  const face = (family: string, weight: number, italic = false) =>
    catalogue.find(entry => entry.family === family && entry.weight === weight && entry.italic === italic)
  const regular = face("Microsoft YaHei", 400)
  const bold = face("Microsoft YaHei", 700)
  const italic = face("Arial", 400, true)
  const supplied = regular && bold && italic
  const family = supplied ? regular.label : "X Printer Missing Family"
  const header = new Paragraph({ children: [new TextRun({ text: fullwidthOne, font: family, bold: true })] })
  const footer = new Paragraph({
    children: [new TextRun({ text: "Footer", font: supplied ? italic.family : "Liberation Sans", italics: true })]
  })
  const cell = new TableCell({
    children: [new Paragraph({ children: [new TextRun({ text: fullwidthTwo, font: family })] })]
  })
  const document = new Document({
    sections: [
      {
        headers: { default: new Header({ children: [header] }) },
        footers: { default: new Footer({ children: [footer] }) },
        children: [new Table({ rows: [new TableRow({ children: [cell] })] })]
      }
    ]
  })
  const path = resolve(folder, "families.docx")
  await Bun.write(path, await Packer.toBuffer(document))
  browser("open", `${address}/#access=${link}`)
  browser("wait", ".intake-title")
  evaluate(`(() => {
    const original = window.fetch
    window.faces = []
    window.fetch = (resource, options) => {
      const path = new URL(resource, location.href).pathname
      if (path.endsWith('.ttf')) window.faces.push(path)
      return original(resource, options)
    }
    return true
  })()`)
  browser("upload", "#file", path)
  browser("wait", ".xp-font-trigger")
  if (supplied) assert.deepEqual(evaluate("window.faces.sort()"), [regular.url, bold.url, italic.url].sort())
  checkLayout("document-families")
  browser("click", "cap-widget")
  await until(
    () => evaluate("document.querySelector('.send button')?.disabled === false"),
    "Font family test Cap failed"
  )
  browser("click", ".send button")
  await until(() => evaluate("!!document.querySelector('.result strong')"), "Cannot print table and page furniture")
  const id = evaluate("document.querySelector('.result strong').innerText")
  await printNext(site, id, address)
  await printed()
  const { fonts } = await checkEmbeddedFonts(simulationOutput(site, id))
  assert.deepEqual(
    fonts.sort(),
    supplied
      ? ["ArialItalic", "MicrosoftYaHei", "MicrosoftYaHeiBold"]
      : ["LiberationSansItalic", "NotoSansSC", "NotoSansSCBold"]
  )
  console.log(
    `PASS header, table cell and footer with ${supplied ? "localized server fonts" : "bundled fallback fonts"}`
  )
}

async function checkProtectedAccess(address: string, upstream: string, id: string) {
  const other = id === "0000000000000000" ? "1111111111111111" : "0000000000000000"
  const status = (job: string, headers: Record<string, string> = {}) => fetch(`${address}/api/jobs/${job}`, { headers })
  for (const job of [id, other]) {
    const response = await status(job)
    assert.equal(response.status, 403)
    assert.deepEqual(await response.json(), { error: "captcha" })
  }
  browser("reload")
  browser("wait", ".query cap-widget")
  assert(!evaluate("!!document.querySelector('.result')"))
  checkLayout("jobs-direct")
  const used = await lookupJob(id)
  assert.equal((await status(id, { "X-Cap-Token": used })).status, 403)
  browser("fill", ".query input[name=job]", other)
  await verifyForm()
  browser("click", ".query button[type=submit]")
  await text(en.no_job)
  assert(evaluate("document.querySelector('.query button[type=submit]').disabled"))
  const errorLayout = () =>
    evaluate(`(() => {
      const error = document.querySelector('.entry-form [role=alert]').getBoundingClientRect()
      const button = document.querySelector('.query button[type=submit]').getBoundingClientRect()
      const aligned = Math.abs(error.y + error.height / 2 - button.y - button.height / 2) < 1
      return { aligned, separated: error.right <= button.left || error.bottom <= button.top || button.bottom <= error.top }
    })()`)
  assert.deepEqual(errorLayout(), { aligned: true, separated: true })
  checkLayout("jobs-not-found")
  browser("set", "viewport", "360", "780")
  assert.deepEqual(errorLayout(), { aligned: false, separated: true })
  checkLayout("jobs-not-found-mobile")
  browser("open", `${address}/jobs`)
  browser("wait", ".entry .continue")
  checkLayout("jobs-mobile")
  browser("fill", ".query input[name=job]", id)
  await lookupJob(id)
  assert.equal(evaluate("location.search"), `?id=${id}`)
  assert(!evaluate("!!document.querySelector('.query cap-widget')"))
  browser("open", `${address}/jobs`)
  browser("wait", ".entry .continue")
  browser("click", ".entry .continue")
  await until(() => evaluate("location.search") === `?id=${id}`, "Missing recent job")
  const token = await verifyForm()
  const response = await status(id, { "X-Cap-Token": token })
  assert.equal(response.status, 200)
  const job = await response.json()
  assert.equal(job.state, "completed")
  assert(!("client" in job || "ip" in job || "objectKey" in job || "submission" in job || "blockingJobId" in job))
  assert.equal(job.events.at(-1).state, job.state)
  assert(job.trackingToken)
  const headers = { "X-Job-Token": job.trackingToken }
  assert.equal((await status(id, headers)).status, 200)
  assert.equal((await status(other, headers)).status, 403)
  console.log("PASS manual, direct and recent lookup, single-use Cap, job-scoped polling and private metadata")

  browser("open", `${address}/admin`)
  await text(en.signin)
  checkLayout("login-mobile")
  await submitLogin(false, "incorrect")
  await text(en.wrong)
  browser("set", "viewport", "1280", "800")
  checkLayout("login-retry")
  await submitLogin()
  waitAction(en.new_code)
  for (let attempt = 3; attempt <= 6; attempt++) {
    const response = await fetch(`${address}/api/auth/sign-in/username`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": `192.0.2.${attempt}`,
        "X-Printer-Peer": `192.0.2.${attempt}`
      },
      body: JSON.stringify(credentials)
    })
    assert.equal(response.status, attempt === 6 ? 429 : 403)
    assert.equal((await response.json()).error, attempt === 6 ? "rate" : "captcha")
    assert(!response.headers.has("set-cookie"))
    if (attempt === 6) {
      const delay = Number(response.headers.get("retry-after"))
      assert(delay > 0 && delay <= 60)
    }
  }
  const independent = await fetch(`${upstream}/api/auth/sign-in/username`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}"
  })
  assert.equal(independent.status, 403)
  assert.equal((await independent.json()).error, "captcha")
  signOut()
  await text(en.signin)
  console.log("PASS login verification, credential retry, IP throttling behind Worker and independent sign-out")
}

async function checkEdge() {
  const site = "Edge"
  const deviceId = crypto.randomUUID()
  const token = `xp_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`
  const hash = new Bun.CryptoHasher("sha256").update(token).digest("hex")
  tokens.set(site, token)
  stationIds.set(site, deviceId)
  await database`INSERT INTO devices (id, remark, token_hash) VALUES (${deviceId}, ${site}, ${hash})`
  const reserve = () => Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() })
  const edge = reserve()
  const upstream = reserve()
  const address = edge.url.origin
  const privateUrl = upstream.url.origin
  const privatePort = String(upstream.port)
  await Promise.all([edge.stop(true), upstream.stop(true)])
  const gateway = Bun.spawn([process.execPath, "e2e/edge.ts", privatePort], {
    env: { ...env, APP_URL: address, S3_PUBLIC_ENDPOINT: address, BEHIND_CADDY: "true" },
    stdout: "inherit",
    stderr: "inherit"
  })
  try {
    for (let remaining = 50; remaining > 0; remaining--) {
      if (
        await fetch(`${address}/api/health`)
          .then(response => response.ok)
          .catch(() => false)
      )
        break
      await Bun.sleep(200)
    }
    assert.equal((await fetch(`${privateUrl}/api/admin`)).status, 401)
    assert.equal((await fetch(`${address}/api/admin`)).status, 401)
    const heartbeat = () =>
      fetch(`${address}/api/device/heartbeat`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: site,
          enabled: true,
          printers: [{ name: simulatorName, color: true, duplex: true }]
        })
      })
    assert((await heartbeat()).ok)
    const [printer] =
      await database`UPDATE printers SET enabled=true, name=${site} WHERE device_id=${deviceId} RETURNING id`
    const link = crypto.randomUUID()
    await database`INSERT INTO access_codes (id, name, enabled, starts_at, printer_id)
      VALUES (${link}, ${site}, true, now(), ${printer.id})`
    browser("set", "viewport", "1280", "800")
    browser("open", address)
    browser("wait", "#link")
    assert(!evaluate(`!!document.querySelector('a[href^="/admin"]')`))
    browser("open", `${address}/#access=${link}`)
    browser("wait", ".intake-title")
    assert(!evaluate(`!!document.querySelector('.intake .panel-footer')`))
    browser("upload", "#file", resolve(folder, "test.docx"))
    await until(
      () =>
        evaluate(
          "!!document.querySelector('.xp-document canvas') && !!document.querySelector('cap-widget')?.shadowRoot"
        ),
      "Missing Edge preview"
    )
    click(en.color)
    click(en.double)
    chooseOption("#duplex-mode", "hardware")
    click(en.more_copies)
    browser("click", "cap-widget")
    await until(() => evaluate("!document.querySelector('.send button').disabled"), "Edge Cap failed")
    browser("click", ".send button")
    await until(() => evaluate("!!document.querySelector('.result strong')"), "Missing Edge job")
    const id = evaluate("document.querySelector('.result strong').innerText")
    const [row] = await database`SELECT settings, client, file_name FROM print_jobs WHERE id=${id}`
    assert.equal(row.file_name, "test.docx.pdf")
    assert(row.settings.color && row.settings.duplex && row.settings.copies === 2)
    assert.equal(row.client.ip, "203.0.113.19")
    assert.equal(row.client.region, "TW / Taipei")
    await printNext(site, id, address)
    await printed()
    await checkEmbeddedFonts(simulationOutput(site, id))
    console.log("PASS Worker → local VPC stub → private Web API → signed RustFS download → color duplex simulator")
    await checkProtectedAccess(address, privateUrl, id)
    if (process.argv.includes("--access")) return
    assert((await heartbeat()).ok)
    await checkFonts(address, site, link)
    assert((await heartbeat()).ok)
    await checkDocumentFamilies(address, site, link)
  } finally {
    gateway.kill()
    await gateway.exited
  }
}

async function checkApplication() {
  const url = await signIn()
  const access = new URL(url).hash.slice(8)
  await checkAccessWindow(access)
  await checkPrintPolicy()
  browser("open", origin)
  waitAction(en.enter)
  browser("fill", "#link", url)
  browser("press", "Enter")
  waitAction(en.choose)
  assert.equal(evaluate("location.hash"), "")
  checkLayout("upload")
  assert(!evaluate("!!document.querySelector('.setting, .send')"), "Print options appeared before document selection")
  browser("set", "viewport", "360", "780")
  checkLayout("upload-mobile")
  browser("set", "viewport", "1280", "800")
  await checkEditor()
  await checkInsertions()
  await publish(east, false)
  await publish(west, true)
  browser("upload", "#file", resolve("public/app-icon.png"))
  waitAction(en.replace)
  click(en.remove_file)
  waitAction(en.choose)
  const socket = socketFor(tokens.get(east)!)
  const other = socketFor(tokens.get(west)!)
  let wakes = 0
  let otherWakes = 0
  socket.onmessage = message => {
    if (message.data === "wake") wakes++
  }
  other.onmessage = message => {
    if (message.data === "wake") otherWakes++
  }
  await until(() => wakes > 0 && otherWakes > 0, "Missing WS connection")
  const ids = [await send(resolve(folder, "pages.pdf"), "pdf", east, "lost")]
  assert(wakes >= 2, "No WebSocket notification after submission")
  await checkReplay(access, ids[0], false)
  assert.equal(other.readyState, WebSocket.OPEN)
  assert.equal(otherWakes, 1, "Submission woke an unrelated device")
  socket.close()
  other.close()
  for (const [path, kind] of [
    [resolve(folder, "test.docx"), "docx"],
    [resolve("public/app-icon.png"), "image"]
  ]) {
    click(en.another)
    waitAction(en.choose)
    if (kind === "image") {
      checkExportedMargins()
      browser("set", "viewport", "390", "844")
    }
    ids.push(await send(path, kind))
  }
  await checkAdminQueue(ids[2])
  await checkQueue(ids)
  await printed()
  await checkPrinterFaults(access)
  checkLayout("completed")
  await desktopPrint()
  browser("fill", ".query input[name=job]", ids[0])
  await lookupJob(ids[0])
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
  console.log("PASS admin access, QR revocation, job lookup, polling and mobile layout")
}

function checkKeyTab(protocol: "MCP" | "HTTP") {
  const action = en.create_api_key.replace("{protocol}", protocol)
  waitAction(action)
  assert.deepEqual(
    evaluate(`({
      selected: Array.from(document.querySelectorAll('[role=tab][aria-selected=true]'), tab => tab.innerText),
      panels: Array.from(document.querySelectorAll('[role=tabpanel]')).filter(panel => panel.getClientRects().length).length,
      endpoints: Array.from(document.querySelectorAll('[role=tabpanel] .admin-title code'), code => code.innerText),
      actions: Array.from(document.querySelectorAll('[role=tabpanel] .admin-title button[data-size=sm]'), button => button.ariaLabel),
      keys: Array.from(document.querySelectorAll('.key-row strong'), key => key.innerText).sort()
    })`),
    {
      selected: [protocol],
      panels: 1,
      endpoints: [`${origin}/api/${protocol === "MCP" ? "mcp" : "v1"}`],
      actions: [action],
      keys: protocol === "MCP" ? ["Front desk"] : ["HTTP", "HTTP", "HTTP", "Other"]
    }
  )
}

const create = (path: string, data: object) =>
  evaluate(`fetch('/api/admin/${path}', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(${JSON.stringify(data)}) }).then(response => response.json())`)

async function checkMobileNavigation() {
  browser("set", "viewport", "360", "780")
  assert(openAdminMenu())
  checkLayout("admin-drawer")
  assert.deepEqual(
    evaluate(`Array.from(document.querySelectorAll('.admin-drawer a'), link => link.innerText.trim())`),
    [en.codes, en.devices, en.api_keys, en.queue, en.history, en.storage, en.diagnostics, en.home, en.track]
  )
  assert(evaluate("Array.from(document.querySelectorAll('.admin-drawer a')).every(link => link.offsetHeight >= 44)"))
  browser("press", "Escape")
  await until(() => evaluate("document.activeElement.matches('.admin-trigger')"), "Menu did not restore focus")
  section("history")
  await text(en.history)
  section("storage")
  await text(en.storage_used)
  browser("set", "viewport", "680", "320")
  assert(openAdminMenu())
  checkLayout("admin-drawer-landscape")
  assert(
    evaluate(`(() => {
      const link = document.querySelector('.admin-drawer a[href="/jobs"]')
      link.scrollIntoView({ block: 'end' })
      const bounds = link.getBoundingClientRect()
      const footer = document.querySelector('.admin-drawer button[aria-label="${en.signout}"]')
      return bounds.top >= 48 && bounds.bottom <= footer.getBoundingClientRect().top
        && footer.getBoundingClientRect().bottom <= innerHeight
    })()`),
    "Landscape menu cannot scroll to its last link above sign-out"
  )
  browser("click", `[aria-label="${en.doc_close}"]`)
  await until(() => evaluate("!document.querySelector('.admin-drawer')"), "Close button did not dismiss menu")
  browser("set", "viewport", "1080", "720")
  assert(openAdminMenu())
  browser("set", "viewport", "1081", "720")
  browser("wait", "aside.admin-nav")
  checkLayout("admin-sidebar")
  assert(!evaluate("!!document.querySelector('.admin-drawer, [data-slot=sheet-overlay]')"))
  browser("set", "viewport", "320", "640")
  signOut()
  await text(en.signin)
  assert(!evaluate("!!document.querySelector('.admin-trigger')"))
  browser("set", "device", "iPhone 14")
  browser("open", origin + "/admin")
  await text(en.signin)
  await submitLogin(true)
  browser("wait", ".admin-trigger")
  browser("tap", ".admin-trigger")
  browser("wait", ".admin-drawer[data-open]")
  browser("tap", "[data-section=storage]")
  await text(en.storage_used)
  browser("tap", "[data-file]:first-child [aria-haspopup=menu]")
  browser("wait", "[role=menu][data-state=open]")
  browser("tap", "[role=menuitem][data-variant=destructive]")
  await text(en.file_delete_upload)
  browser("tap", `[role=dialog] [aria-label="${en.cancel}"]`)
  await until(() => evaluate("!document.querySelector('[role=dialog]')"), "Touch cancellation failed")
  browser("tap", ".admin-trigger")
  browser("wait", ".admin-drawer[data-open]")
  browser("tap", '.admin-drawer a[href="/jobs"]')
  browser("wait", ".query input[name=job]")
  assert(!evaluate("!!document.querySelector('.admin-trigger, .admin-drawer')"))
  assert(evaluate("!!document.querySelector('.topbar nav').offsetWidth"))
  console.log("PASS mobile sidebar, touch navigation, focus, landscape scrolling, desktop resize and sign-out")
}

async function checkStorage() {
  const inventory = (): StoredFile[] => evaluate("fetch('/api/admin/storage').then(response => response.json())")
  const row = (id: string) => `[data-file="${id}"]`
  const trigger = (id: string) => `${row(id)} [aria-haspopup=menu]`
  const openFileMenu = (id: string) => openMenu(trigger(id), [en.doc_preview, en.download, en.file_delete])
  const count = () => evaluate("document.querySelectorAll('[data-file]').length")
  const close = () => until(() => evaluate("!document.querySelector('[role=dialog]')"), "Dialog did not close")
  const printer = "Front desk"
  const station = create("devices", { remark: printer })
  tokens.set(unique, station.token)
  assert((await publish(unique, true)).ok)
  await database`UPDATE printers SET enabled=true, timeout_seconds=3600`
  const { token } = create("keys", {
    protocol: "http",
    name: "Office",
    printerIds: null,
    enabled: true,
    expiresAt: null,
    startsAt: new Date().toISOString()
  })
  const rest = (path: string, body: object) =>
    fetch(`${origin}/api/v1/${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body)
    })
  section("storage")
  await text(en.storage_empty)
  assert.deepEqual(inventory(), [])
  const pdf = await PDFDocument.create()
  pdf.addPage().drawText("Printer storage check", { x: 48, y: 720 })
  const bytes = await pdf.save()
  const data = Buffer.from(bytes).toString("base64")
  const upload = await rest("files", {
    files: [
      { name: downloadName, data },
      { name: "Office floor plan.pdf", data }
    ]
  })
  assert.equal(upload.status, 201)
  const [source, second] = (await upload.json()).files
  assert.notEqual(source.key, second.key)
  const [{ object_key: sourceKey }] = await database`SELECT object_key FROM api_uploads WHERE id=${source.key}`
  const [secondRow] = await database`SELECT object_key FROM api_uploads WHERE id=${second.key}`
  assert.equal(secondRow.object_key, sourceKey)
  assert.deepEqual(new Uint8Array(await storage.file(sourceKey).arrayBuffer()), bytes)
  const submission = { printer, fileKeys: [source.key] }
  const job = await rest("jobs", submission)
  assert.equal(job.status, 201)
  const { id } = await job.json()
  const [{ object_key: key }] = await database`SELECT object_key FROM print_jobs WHERE id=${id}`
  const jobBytes = (await storage.file(key).stat()).size
  const adminFile = `/api/admin/jobs/${id}/pdf`
  const sourcePath = `/api/admin/uploads/${source.key}/pdf`
  for (const path of ["/api/admin/storage", adminFile, sourcePath]) {
    assert.equal((await fetch(origin + path)).status, 401)
    assert.equal((await fetch(origin + path, { method: "DELETE" })).status, 401)
  }
  click(en.refresh)
  browser("wait", row(id))
  assert.equal(count(), 3)
  assert.equal(evaluate(`document.querySelector('${row(id)} td:first-child p').innerText`), id)
  assert(
    evaluate(
      "Array.from(document.querySelectorAll('[data-file]')).every(row => row.querySelectorAll('button, a').length === 1)"
    )
  )
  openFileMenu(id)
  assert(evaluate("document.querySelector('[role=menuitem]:last-child').matches('[aria-disabled=true]')"))
  checkLayout("storage-menu-locked")
  await dismissMenu()
  assert.equal(evaluate(`fetch('${adminFile}', { method: 'DELETE' }).then(response => response.status)`), 409)
  const files = inventory()
  assert.equal(
    files.reduce((sum, file) => sum + file.bytes, 0),
    bytes.length * 2 + jobBytes
  )
  assert.equal(files.find(file => file.id === id)?.bytes, jobBytes)
  assert(!JSON.stringify(files).includes(key))
  const total = () => evaluate("document.querySelector('.storage-usage strong').title")
  assert.equal(total(), `${(bytes.length + jobBytes).toLocaleString("en")} B`)
  checkLayout("storage")
  for (const width of [961, 821, 681, 430, 360, 320]) {
    browser("set", "viewport", String(width), "800")
    checkLayout(`storage-${width}`)
  }
  browser("set", "media", "dark")
  await checkTheme("dark")
  checkLayout("storage-dark")
  assert(openAdminMenu())
  checkLayout("admin-drawer-dark")
  browser("press", "Escape")
  await until(() => evaluate("!document.querySelector('.admin-drawer')"), "Menu did not close")
  openFileMenu(source.key)
  checkLayout("storage-menu-mobile")
  click(en.doc_preview)
  browser("wait", ".job-preview canvas")
  checkLayout("storage-preview-mobile")
  browser("click", "[data-slot=dialog-close]")
  await close()
  assert(evaluate(`document.activeElement.matches('${trigger(source.key)}')`))
  browser("set", "media", "light")
  browser("set", "viewport", "1280", "800")
  const search = ".storage-filters input"
  browser("fill", search, "QUARTERLY")
  assert.equal(count(), 2)
  chooseOption(`[aria-label="${en.storage_kind}"]`, "uploads")
  assert.equal(count(), 1)
  browser("wait", row(source.key))
  browser("fill", search, id)
  await text(en.storage_no_matches)
  click(en.storage_reset)
  assert.equal(count(), 3)
  browser("fill", search, id.toLowerCase())
  assert.equal(count(), 1)
  openFileMenu(id)
  click(en.doc_preview)
  browser("wait", ".job-preview canvas")
  checkLayout("storage-preview")
  browser("press", "Escape")
  await close()
  browser("focus", search)
  browser("press", "Control+a")
  browser("press", "Backspace")
  assert.equal(count(), 3)
  chooseOption(`[aria-label="${en.storage_sort}"]`, "largest")
  assert.equal(evaluate("document.querySelector('[data-file]').dataset.file"), id)
  openFileMenu(source.key)
  checkLayout("storage-menu")
  browser("click", "[role=menu] a[download]")
  await menuClosed()
  const downloaded = Bun.file(resolve(downloadFolder, downloadName))
  for (let attempt = 0; attempt < 50 && !(await downloaded.exists()); attempt++) await Bun.sleep(100)
  assert.deepEqual(await readdir(downloadFolder), [downloadName])
  assert.deepEqual(new Uint8Array(await downloaded.arrayBuffer()), bytes)
  const begin = (file: string) => {
    openFileMenu(file)
    browser("click", "[role=menuitem][data-variant=destructive]")
  }
  const confirm = async (file: string) => {
    browser("click", "[role=dialog] [data-variant=destructive]")
    await close()
    await until(() => evaluate(`document.querySelector('${row(file)}') === null`), "File still listed")
  }
  begin(source.key)
  await text(en.file_delete_upload)
  checkLayout("storage-confirm")
  click(en.cancel)
  await close()
  assert(evaluate(`document.activeElement.matches('${trigger(source.key)}')`))
  assert.equal(count(), 3)
  begin(source.key)
  await confirm(source.key)
  assert.equal(total(), `${(bytes.length + jobBytes).toLocaleString("en")} B`)
  assert(await storage.file(sourceKey).exists())
  assert.equal(evaluate(`fetch('/api/admin/uploads/${second.key}/pdf').then(response => response.status)`), 200)
  assert.equal((await rest("jobs", submission)).status, 404)
  assert(await storage.file(key).exists())
  assert.equal(evaluate(`fetch('${sourcePath}').then(response => response.status)`), 404)
  const { job: claimed } = await (await requestClaim(unique)).json()
  assert.equal(claimed.id, id)
  for (const state of ["leased", "printing", "review", "completed"]) {
    if (state !== "leased") assert((await device("event", { deviceId: unique, id, lease: claimed.lease, state })).ok)
    if (state !== "completed")
      assert.equal(evaluate(`fetch('${adminFile}', { method: 'DELETE' }).then(response => response.status)`), 409)
  }
  click(en.refresh)
  await text(en.completed)
  const repeated = await rest("jobs", { printer, fileKeys: [second.key] })
  assert.equal(repeated.status, 201)
  const { id: nextId } = await repeated.json()
  assert.notEqual(nextId, id)
  const [copy] = await database`SELECT object_key FROM print_jobs WHERE id=${nextId}`
  assert.equal(copy.object_key, key)
  begin(id)
  await text(en.file_delete_job)
  await confirm(id)
  assert(await storage.file(key).exists())
  assert.equal(evaluate(`fetch('${adminFile}').then(response => response.status)`), 404)
  assert.equal(evaluate(`fetch('/api/admin/jobs/${nextId}/pdf').then(response => response.status)`), 200)
  const cancelled = await fetch(`${origin}/api/v1/jobs/${nextId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` }
  })
  assert(cancelled.ok)
  assert.equal(
    evaluate(`fetch('/api/admin/jobs/${nextId}/pdf', { method: 'DELETE' }).then(response => response.status)`),
    200
  )
  assert(!(await storage.file(key).exists()))
  assert.equal(inventory()[0].id, second.key)
  section("history")
  await text(id)
  await text(en.completed)
  browser("wait", `[data-job="${id}"] [aria-label="${en.file_deleted}"]:disabled`)
  const bulk = await rest("files", {
    files: Array.from({ length: 25 }, (_, index) => ({ name: `Sheet ${index}.pdf`, data }))
  })
  assert.equal(bulk.status, 201)
  section("storage")
  await text("1–25 of 26")
  assert.equal(count(), 25)
  click(en.next_page)
  assert.equal(count(), 1)
  browser("wait", row(second.key))
  assert.equal(total(), `${bytes.length.toLocaleString("en")} B`)
  console.log(
    "PASS RustFS usage, search, filters, sorting, pagination, mobile and desktop preview, download, deletion and history"
  )
  await checkMobileNavigation()

  const pair = ["one.pdf", "two.pdf"].map((name, index) => ({
    name,
    data: Buffer.concat([bytes, Buffer.from("\n".repeat(index + 1))]).toString("base64")
  }))
  const batches = await Promise.all(
    Array.from({ length: 8 }, async (_, index) => {
      const files = index % 2 ? pair : pair.toReversed()
      const response = await rest("files", { files })
      assert.equal(response.status, 201)
      const uploaded: { name: string; key: string }[] = (await response.json()).files
      assert.deepEqual(
        uploaded.map(file => file.name),
        files.map(file => file.name)
      )
      return uploaded.map(file => file.key)
    })
  )
  assert.equal(new Set(batches.flat()).size, 16)
  const objects =
    await database`SELECT DISTINCT file_name, object_key FROM api_uploads WHERE id IN ${database(batches.flat())}`
  assert.equal(objects.length, 2)
  assert.notEqual(objects[0].object_key, objects[1].object_key)
  for (const object of objects) {
    const actual = await storage.file(object.object_key).arrayBuffer()
    assert.equal(Buffer.from(actual).toString("base64"), pair.find(file => file.name === object.file_name)?.data)
  }
  await database`UPDATE api_uploads SET expires_at=now() WHERE id<>${second.key}`
  server.kill()
  await server.exited
  server = launchTestServer()
  await ready()
  for (let attempt = 0; attempt < 50; attempt++) {
    if ((await database`SELECT object_key FROM pdf_objects`).length === 1) break
    await Bun.sleep(100)
  }
  for (const object of objects) assert(!(await storage.file(object.object_key).exists()))
  assert(await storage.file(sourceKey).exists())
  const remaining = await database`SELECT id FROM api_uploads`
  assert.equal(remaining.length, 1)
  assert.equal(remaining[0].id, second.key)
  console.log("PASS concurrent uploads, independent expiry and last-reference cleanup across a server restart")
}

async function checkApiKeys() {
  const allowAll = "fieldset > div > label [role=checkbox]"
  const firstPrinter = "fieldset [data-slot=scroll-area] label:first-child [role=checkbox]"
  const secondPrinter = "fieldset [data-slot=scroll-area] label:nth-child(2) [role=checkbox]"
  const checkPrinterRows = (height: number) => {
    assert.deepEqual(evaluate("Array.from(document.querySelectorAll('fieldset label'), row => row.offsetHeight)"), [
      height,
      height,
      height
    ])
    assert.equal(
      evaluate("document.querySelector('fieldset [data-slot=scroll-area-viewport]').offsetHeight"),
      height * 2
    )
  }
  const issue = async (protocol: "HTTP" | "MCP", name: string) => {
    const newKey = en.create_api_key.replace("{protocol}", protocol)
    waitAction(newKey)
    click(newKey)
    browser("wait", "input[name=name]")
    browser("fill", "input[name=name]", name)
    assert(evaluate("document.querySelector('button[type=submit]').disabled"))
    if (protocol === "HTTP") await text(en.api_key_no_printers)
    browser("click", protocol === "HTTP" ? allowAll : firstPrinter)
    checkLayout(protocol === "HTTP" ? "key-form-all-empty" : "key-form")
    if (protocol === "MCP") {
      checkPrinterRows(36)
      browser("set", "viewport", "360", "780")
      checkLayout("key-form-mobile")
      checkPrinterRows(44)
      browser("set", "viewport", "1280", "800")
    }
    click(en.issue_key)
    await text(en.api_key_once)
    const [url, token] = evaluate("Array.from(document.querySelectorAll('[role=dialog] input'), input => input.value)")
    assert.equal(url, `${origin}/api/${protocol === "HTTP" ? "v1" : "mcp"}`)
    assert.match(token, new RegExp(`^xp_${protocol.toLowerCase()}_[A-Za-z0-9_-]{43}$`))
    click(en.step_done)
    await until(() => evaluate("!document.querySelector('[role=dialog]')"), "Key did not close")
    return token as string
  }
  section("keys")
  browser("wait", "[role=tab][aria-selected=false]")
  browser("click", "[role=tab][aria-selected=false]")
  const other = await issue("HTTP", "Other")
  await text(en.all_printers)
  const station = create("devices", { remark: "Office" })
  const printer = "Front desk printer"
  tokens.set(unique, station.token)
  stationIds.set(unique, station.id)
  assert(
    (
      await device("heartbeat", {
        deviceId: unique,
        enabled: true,
        printers: [
          { name: simulatorName, color: true, duplex: true },
          { name: "Z", color: false, duplex: false }
        ]
      })
    ).ok
  )
  await database`UPDATE printers SET enabled=true, timeout_seconds=3600,
    name=CASE WHEN local_name=${simulatorName} THEN ${printer} ELSE 'Private' END`
  const [{ id: printerId }] = await database`SELECT id FROM printers WHERE name=${printer}`
  browser("reload")
  const token = await issue("MCP", "Front desk")
  const [{ id, token_hash: hash }] = await database`SELECT id, token_hash FROM api_keys WHERE protocol='mcp'`
  const summary = evaluate("fetch('/api/admin').then(response => response.text())")
  assert(!summary.includes(token) && !summary.includes(hash))
  assert.equal(hash, new Bun.CryptoHasher("sha256").update(token).digest("hex"))
  const settings = {
    protocol: "http",
    name: "HTTP",
    enabled: true,
    printerIds: [printerId],
    expiresAt: null,
    startsAt: new Date(Date.now() - 60_000).toISOString()
  }
  for (const printerIds of [[], undefined, [printerId, printerId]]) {
    assert.equal(create("keys", { ...settings, printerIds }).error, "invalid")
  }
  const http = create("keys", settings)
  const expired = create("keys", { ...settings, expiresAt: new Date(Date.now() - 1000).toISOString() })
  const future = create("keys", { ...settings, startsAt: new Date(Date.now() + 3600_000).toISOString() })
  for (const denied of [expired, future]) {
    assert(denied.token)
    assert.equal(
      (await fetch(`${origin}/api/v1/printers`, { headers: { authorization: `Bearer ${denied.token}` } })).status,
      401
    )
  }
  const printIds = await checkExternalPrinting(
    origin,
    database,
    printer,
    { mcp: token, http: http.token, other, device: station.token, deviceId: unique, simulatorName },
    async fault => (await startSimulator(unique, "", origin, fault, false)).child
  )
  for (const printId of printIds) await printNext(unique, printId)
  console.log("PASS REST and MCP multi-file jobs printed by the native simulator")
  const [crash] = await database`SELECT ip, local_ip, mac FROM device_diagnostics
    WHERE device_id=${station.id} AND code='crash' ORDER BY received_at DESC LIMIT 1`
  assert.equal(crash?.ip, "127.0.0.1")
  const adapters = Object.values(networkInterfaces())
    .flat()
    .filter(adapter => adapter && !adapter.internal && adapter.mac !== "00:00:00:00:00:00")
  if (adapters.some(adapter => adapter?.family === "IPv4" && !adapter.address.startsWith("169.254."))) {
    assert(adapters.some(adapter => adapter?.address === crash.local_ip && adapter?.mac.toUpperCase() === crash.mac))
    console.log("PASS simulator crash report matches a local network adapter's IP and MAC")
  }
  browser("reload")
  await text("Front desk")
  checkKeyTab("MCP")
  checkLayout("api-keys")
  browser("focus", "[role=tab][aria-selected=true]")
  browser("press", "ArrowRight")
  checkKeyTab("HTTP")
  checkLayout("api-keys-http")
  browser("set", "viewport", "360", "780")
  checkLayout("api-keys-http-mobile")
  browser("click", "[role=tab][aria-selected=false]")
  checkKeyTab("MCP")
  checkLayout("api-keys-mobile")
  browser("set", "viewport", "320", "640")
  checkLayout("api-keys-en-small")
  browser("set", "viewport", "1280", "800")
  const actions = "[role=tabpanel] .key-row [aria-haspopup=menu]"
  const probe = () => fetch(`${origin}/api/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}` } })
  for (const enabled of [false, true]) {
    browser("click", actions)
    click(enabled ? en.enable : en.disable)
    await menuClosed()
    await until(
      () =>
        evaluate(`document.querySelector('[role=tabpanel] .status').textContent`) ===
        (enabled ? en.enabled : en.paused),
      "Key toggle failed"
    )
    assert.equal((await probe()).status === 401, !enabled)
  }
  browser("click", actions)
  click(en.edit)
  browser("wait", secondPrinter)
  browser("click", allowAll)
  browser("wait", `${secondPrinter}:disabled[aria-checked=true]`)
  checkLayout("key-form-all")
  click(en.save)
  await until(() => evaluate("!document.querySelector('[role=dialog]')"), "Edit did not close")
  await text(en.all_printers)
  assert.equal((await database`SELECT printer_ids FROM api_keys WHERE id=${id}`)[0].printer_ids, null)
  browser("click", actions)
  click(en.edit)
  browser("wait", `${allowAll}[aria-checked=true]`)
  browser("click", allowAll)
  assert(evaluate("document.querySelector('button[type=submit]').disabled"))
  browser("click", firstPrinter)
  browser("click", secondPrinter)
  click(en.save)
  await text("Private")
  await until(() => evaluate("!document.querySelector('[role=dialog]')"), "Edit did not close")
  assert.equal((await database`SELECT cardinality(printer_ids) AS count FROM api_keys WHERE id=${id}`)[0].count, 2)
  browser("click", actions)
  click(en.api_key_delete)
  await text(en.api_key_delete_warning)
  browser("click", "[role=dialog] button[type=submit]")
  await text(en.api_key_empty.replace("{protocol}", "MCP"))
  assert.equal((await probe()).status, 401)
  console.log("PASS MCP and HTTP tabs, admin key creation, isolation, time windows, editing, revocation and deletion")
  section("storage")
  for (const printId of printIds) browser("wait", `[data-file="${printId}"]`)
  await text("MCP · Front desk")
  checkLayout("storage-external")
  await checkPrintBounds(printIds[0], "rest-rotated", 297, 210, [242.5, 287.5, 186.75, 201.75])
  await checkPrintBounds(printIds[1], "mcp-invoice-top", 210, 297, [4.2, 205.8, 4.2, 135.8])
  console.log("PASS rotated REST output and top-aligned MCP invoice on portrait A4")
  signOut()
  await text(en.signin)
  for (const printId of printIds) {
    assert.equal((await fetch(`${origin}/api/jobs/${printId}`)).status, 403)
    browser("open", `${origin}/jobs?id=${printId}`)
    await lookupJob(printId)
    await text(en.completed)
  }
  console.log("PASS public tracking of completed HTTP and MCP jobs after verification")
}

async function checkPrintBounds(
  id: string,
  name: string,
  width: number,
  height: number,
  expected: [left: number, right: number, top: number, bottom: number]
) {
  const output = await PDFDocument.load(await Bun.file(simulationOutput(unique, id)).arrayBuffer())
  for (const page of output.getPages()) {
    assert(Math.abs((page.getWidth() * 25.4) / 72 - width) < 0.01)
    assert(Math.abs((page.getHeight() * 25.4) / 72 - height) < 0.01)
  }
  openMenu(`[data-file="${id}"] [aria-haspopup=menu]`, [en.doc_preview, en.download, en.file_delete])
  click(en.doc_preview)
  browser("wait", ".job-preview canvas")
  const bounds = evaluate(`(() => {
    const canvas = document.querySelector('.job-preview canvas')
    const { width, height } = canvas
    const pixels = canvas.getContext('2d').getImageData(0, 0, width, height).data
    let left = width, right = 0, top = height, bottom = 0
    for (let index = 0; index < pixels.length; index += 4) {
      if (pixels[index + 1] > 180 || pixels[index + 3] < 100) continue
      const column = index / 4 % width
      const row = Math.floor(index / 4 / width)
      left = Math.min(left, column)
      right = Math.max(right, column)
      top = Math.min(top, row)
      bottom = Math.max(bottom, row)
    }
    return [left / width * ${width}, right / width * ${width}, top / height * ${height}, bottom / height * ${height}]
  })()`)
  assert(
    expected.every((value, index) => Math.abs(bounds[index] - value) < 1),
    `${name} bounds in mm: ${JSON.stringify(bounds)}`
  )
  checkLayout(name)
  browser("press", "Escape")
  await until(() => evaluate("!document.querySelector('[role=dialog]')"), "Print preview did not close")
}

function launchTestServer() {
  return Bun.spawn([process.execPath, "e2e/server.ts"], {
    env,
    stdout: "inherit",
    stderr: "inherit"
  })
}
async function ready() {
  for (let tries = 0; tries < 50; tries++) {
    if (
      await fetch(`${origin}/api/health`)
        .then(response => response.ok)
        .catch(() => false)
    )
      return
    await Bun.sleep(250)
  }
  throw new Error("Test server failed to start")
}
await admin`CREATE DATABASE ${admin(unique)}`
let server = launchTestServer()
try {
  if (!setupOnly) await makeFiles()
  await ready()
  await checkFirstRender()
  await checkSetup()
  if (setupOnly) {
    await submitLogin()
    waitAction(en.new_code)
    console.log("PASS login after setup")
    if (externalOnly) await checkApiKeys()
    if (storageOnly) await checkStorage()
    if (devicesOnly) await checkDeviceAccess()
  } else if (duplexOnly) {
    await checkManagedDuplex()
  } else if (process.argv.includes("--edge") || process.argv.includes("--access")) {
    await checkEdge()
  } else if (process.argv.includes("--editor")) {
    const id = crypto.randomUUID()
    await database`INSERT INTO access_codes (id, name, enabled, starts_at) VALUES (${id}, 'Office', true, now())`
    browser("open", `${origin}/#access=${id}`)
    waitAction(en.choose)
    browser("set", "viewport", "1280", "800")
    await checkEditor()
    await checkInsertions()
    await checkLocalFonts()
    await checkEditorTouch()
  } else {
    await checkApplication()
    await checkEditorTouch()
    browser("close")
    await checkEdge()
  }
} catch (error) {
  try {
    shot("failure")
  } catch {}
  try {
    console.error(browser("errors").errors)
  } catch {}
  throw error
} finally {
  await stopClients().catch(error => console.error(error))
  try {
    browser("close")
  } catch {}
  server.kill()
  await server.exited
  try {
    for (const row of await database`SELECT object_key FROM pdf_objects`) await storage.file(row.object_key).delete()
  } finally {
    await database.end()
    await admin`DROP DATABASE ${admin(unique)} WITH (FORCE)`
    await admin.end()
  }
  if (storageOnly) {
    await rm(resolve(downloadFolder, downloadName), { force: true })
    await rmdir(downloadFolder)
  }
}
