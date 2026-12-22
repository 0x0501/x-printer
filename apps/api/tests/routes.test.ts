import { expect, test } from "bun:test"
import { fontCatalogue } from "../src/fonts"
import { visitor } from "../src/visitor"

const origin = "http://localhost:3000"
Object.assign(process.env, {
  APP_URL: origin,
  DATABASE_URL: "postgres://localhost:1/unused",
  BETTER_AUTH_SECRET: crypto.randomUUID(),
  S3_ENDPOINT: "http://localhost:1",
  S3_BUCKET: "unused",
  S3_ACCESS_KEY_ID: "unused",
  S3_SECRET_ACCESS_KEY: "unused"
})
const { createApi } = await import("../src/app")
const api = createApi(await fontCatalogue(`${import.meta.dir}/missing-fonts`))
const source = visitor(new Headers(), "127.0.0.1")

function request(path: string, init?: RequestInit) {
  return api.request(`/api${path}`, init, { source })
}

test("admin middleware protects the dashboard, nested PDFs and mutations", async () => {
  for (const [path, method] of [
    ["/admin", "GET"],
    ["/admin/jobs/0123456789ABCDEF/pdf", "GET"],
    ["/admin/devices", "PATCH"],
    ["/admin/codes", "POST"]
  ]) {
    const response = await request(path, { method })
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: "unauthorized" })
  }
})

test("reject a cross-origin write before processing its body", async () => {
  const response = await request("/jobs", { method: "POST", headers: { origin: "http://localhost:4000" } })
  expect(response.status).toBe(403)
  expect(await response.json()).toEqual({ error: "origin" })
})

test("allow only the configured Better Auth endpoints and require Cap", async () => {
  expect((await request("/auth/sign-up/email", { method: "POST" })).status).toBe(404)
  const oversized = { method: "POST", headers: { "Content-Length": "4097", "Content-Type": "application/json" } }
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
