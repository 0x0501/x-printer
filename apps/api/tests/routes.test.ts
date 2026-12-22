import { expect, test } from "bun:test"
import { resolveDatabaseUrl } from "@/api/database-url"
import { fontCatalogue } from "@/api/fonts"
import { visitor } from "@/api/visitor"

const origin = "http://localhost:3000"
Object.assign(process.env, {
  APP_URL: origin,
  DATABASE_PASSWORD: "",
  DATABASE_URL: "postgres://localhost:1/unused",
  BETTER_AUTH_SECRET: crypto.randomUUID(),
  S3_ENDPOINT: "",
  S3_SECRET_ACCESS_KEY: "unused"
})
const { createApi } = await import("@/api/app")
const { transition } = await import("@/api/queue")
const api = createApi(await fontCatalogue(`${import.meta.dir}/missing-fonts`))
const source = visitor(new Headers(), "127.0.0.1")

function request(path: string, init?: RequestInit) {
  return api.request(`/api${path}`, init, { source })
}

test("prefer the bundled database password and preserve external connection options", () => {
  const DATABASE_URL = "postgresql://app:secret@db.example.org/app?sslmode=require"
  const DATABASE_PASSWORD = "pw:@/%?#$!"
  const local = new URL(resolveDatabaseUrl({ DATABASE_URL, DATABASE_PASSWORD }))
  expect(local.hostname).toBe("127.0.0.1")
  expect(decodeURIComponent(local.password)).toBe(DATABASE_PASSWORD)
  expect(local.pathname).toBe("/xprinter")
  expect(new URL(resolveDatabaseUrl({ DATABASE_PASSWORD, DATABASE_HOST: "postgres" })).hostname).toBe("postgres")
  expect(resolveDatabaseUrl({ DATABASE_PASSWORD: "", DATABASE_URL })).toBe(DATABASE_URL)
  expect(() => resolveDatabaseUrl({})).toThrow("DATABASE_PASSWORD")
})

test("setup requires a small same-origin JSON request and valid credentials", async () => {
  const send = (body: string, headers: Record<string, string>) => request("/setup", { method: "POST", headers, body })
  const headers = { "Content-Type": "application/json", origin }
  expect((await send("{}", { origin })).status).toBe(415)
  expect((await send("{}", { ...headers, origin: "https://other.example.org" })).status).toBe(403)
  expect((await send("{}", { "Content-Type": "application/json" })).status).toBe(403)
  expect((await send("x".repeat(4097), headers)).status).toBe(413)
  const valid = { code: crypto.randomUUID(), username: "tester", password: "test-password" }
  for (const changes of [{ username: "a b" }, { password: "short" }, { role: "admin" }, { code: "" }]) {
    expect((await send(JSON.stringify({ ...valid, ...changes }), headers)).status).toBe(400)
  }
  expect((await send("{}", headers)).status).toBe(429)
})

test("admin middleware protects the dashboard, nested PDFs and mutations", async () => {
  for (const [path, method] of [
    ["/admin", "GET"],
    ["/admin/diagnostics", "GET"],
    ["/admin/jobs/0123456789ABCDEF/pdf", "GET"],
    ["/admin/devices", "PATCH"],
    ["/admin/codes", "POST"]
  ]) {
    const response = await request(path, { method })
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: "unauthorized" })
  }
})

test("separate retryable preflight errors from existing Windows jobs", () => {
  expect(transition("leased", "retry", 2)).toBe("queued")
  expect(transition("leased", "retry", 3)).toBe("failed")
  expect(transition("leased", "invalid", 0)).toBe("failed")
  expect(transition("printing", "unsupported", 0)).toBe("failed")
  expect(transition("failed", "unsupported", 0)).toBe("failed")
  expect(transition("review", "unsupported", 0)).toBeNull()
  expect(transition("leased", "blocked", 3)).toBe("queued")
  expect(transition("leased", "reconcile", 0)).toBe("review")
  expect(transition("printing", "unsubmitted", 1)).toBe("queued")
  expect(transition("printing", "retry", 1)).toBeNull()
  expect(transition("printing", "timeout", 1)).toBe("review")
  expect(transition("review", "blocked", 0)).toBeNull()
  expect(transition("review", "unsubmitted", 0)).toBeNull()
  expect(transition("review", "completed", 0)).toBe("completed")
  for (const state of ["invalid", "unsupported", "reconcile", "blocked", "unsubmitted", "retry", "printing"] as const)
    expect(transition("completed", state, 0)).toBeNull()
})

test("claims require at least one eligible printer", async () => {
  const headers = { Authorization: `Bearer xp_${"a".repeat(43)}` }
  for (const printers of [undefined, [], [""]]) {
    const body = JSON.stringify({ deviceId: "office", printers })
    expect((await request("/device/claim", { method: "POST", headers, body })).status).toBe(400)
  }
})

test("submission lookup and diagnostics require credentials and reject unstructured data", async () => {
  expect((await request("/submission")).status).toBe(403)
  const send = (body: string) =>
    request("/device/diagnostics", {
      method: "POST",
      headers: { "Content-Length": String(body.length), Authorization: `Bearer xp_${"a".repeat(43)}` },
      body
    })
  expect((await send("x".repeat(8193))).status).toBe(413)
  expect((await send(JSON.stringify({ deviceId: "office", events: [{ message: "raw stack" }] }))).status).toBe(400)
})

test("reject a cross-origin write before processing its body", async () => {
  const response = await request("/jobs", { method: "POST", headers: { origin: "http://localhost:4000" } })
  expect(response.status).toBe(403)
  expect(await response.json()).toEqual({ error: "origin" })
})

test("allow only the configured Better Auth endpoints and require Cap", async () => {
  expect((await request("/auth/sign-up/email", { method: "POST" })).status).toBe(404)
  const oversized = {
    method: "POST",
    headers: { "Content-Length": "4097", "Content-Type": "application/json" },
    body: "x".repeat(4097)
  }
  expect((await request("/auth/sign-up/email", oversized)).status).toBe(404)
  expect((await request("/auth/sign-in/username", oversized)).status).toBe(413)
  expect((await request("/auth/sign-out", oversized)).status).toBe(413)
  expect((await request("/auth/sign-in/username")).headers.get("Allow")).toBe("POST")
  const response = await request("/auth/sign-in/username", {
    method: "POST",
    headers: { "Content-Type": "application/json", origin },
    body: "{}"
  })
  expect(response.status).toBe(403)
  expect(await response.json()).toEqual({ error: "captcha" })
  expect(response.headers.has("set-cookie")).toBe(false)
})

test("handle public job validation and missing routes with JSON errors", async () => {
  for (const [path, status, error] of [
    ["/jobs/invalid", 400, "invalid"],
    ["/jobs/0123456789ABCDEF", 403, "captcha"],
    ["/access", 403, "expired"],
    ["/unknown", 404, "missing"]
  ] as const) {
    const response = await request(path)
    expect(response.status).toBe(status)
    expect(await response.json()).toEqual({ error })
  }
  for (const path of ["/access", "/jobs/0123456789ABCDEF", "/cap/widget.js", "/cap/cap_wasm_bg.wasm"]) {
    expect((await request(path, { method: "HEAD" })).status).toBe(404)
  }
})

test("require device credentials before upgrading a WebSocket", async () => {
  for (const authorization of [undefined, "Bearer invalid"]) {
    const headers = new Headers({ Upgrade: "websocket", Connection: "Upgrade" })
    if (authorization) headers.set("Authorization", authorization)
    const response = await request("/device/ws", { headers })
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: "unauthorized" })
  }
  expect((await request("/device/ws", { method: "HEAD" })).status).toBe(404)
})

test("check device credentials before parsing and validating JSON", async () => {
  for (const path of ["/device/claim", "/device/event", "/device/heartbeat"]) {
    expect((await request(path, { method: "POST", body: "{" })).status).toBe(401)
    const headers = { Authorization: `Bearer xp_${"a".repeat(43)}` }
    const response = await request(path, { method: "POST", headers, body: "{" })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: "invalid" })
  }
})

test("keep font and Cap responses distinct from the page fallback", async () => {
  const fonts = await request("/fonts")
  expect(await fonts.json()).toEqual([])
  expect(fonts.headers.get("cache-control")).toBe("no-store")
  expect((await request("/fonts", { method: "POST" })).status).toBe(405)
  expect((await request("/fonts/missing.ttf")).status).toBe(404)
  expect((await request("/cap/cap_wasm_bg.wasm")).headers.get("content-type")).toBe("application/wasm")
  expect((await request("/cap/challenge")).status).toBe(405)
  expect((await request("/cap/redeem", { method: "POST", body: "x".repeat(4097) })).status).toBe(413)
})
