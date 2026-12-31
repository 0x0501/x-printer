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
const { resolve, transition } = await import("@/api/queue")
const { currentRemoval, removableBlocker, removalResult } = await import("@/api/windows-queue")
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
    ["/admin/storage", "GET"],
    ["/admin/uploads/invalid/pdf", "GET"],
    ["/admin/uploads/invalid/pdf", "DELETE"],
    ["/admin/jobs/0123456789ABCDEF/pdf", "DELETE"],
    ["/admin/jobs/0123456789ABCDEF/pdf", "GET"],
    ["/admin/devices", "PATCH"],
    ["/admin/devices/remove-job", "POST"],
    ["/admin/keys", "POST"],
    ["/admin/keys/invalid", "DELETE"],
    ["/admin/codes", "POST"]
  ]) {
    const response = await request(path, { method })
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: "unauthorized" })
  }
})

test("stored PDFs use a safe leaf name for browser and API uploads", async () => {
  const { pdfName, storedName } = await import("@/api/storage")
  expect(storedName(encodeURIComponent("Café report.pdf"))).toBe("Café report.pdf")
  expect(storedName("bad%")).toBeNull()
  expect(pdfName("C:\\Users\\Example\\report.docx")).toBe("report.docx.pdf")
  expect(pdfName("../photo.png")).toBe("photo.png.pdf")
  expect(pdfName("\r\nmemo\u202e.PDF")).toBe("memo.pdf")
})

test("all external routes require a protocol-specific Bearer key before parsing", async () => {
  for (const [path, method] of [
    ["/mcp", "POST"],
    ["/mcp", "GET"],
    ["/mcp", "DELETE"],
    ["/v1/printers", "GET"],
    ["/v1/printers/foo", "GET"],
    ["/v1/files", "POST"],
    ["/v1/jobs", "POST"],
    ["/v1/jobs", "GET"],
    ["/v1/jobs/bad", "GET"],
    ["/v1/jobs/0123456789ABCDEF/resolve", "POST"],
    ["/v1/jobs/bad", "DELETE"]
  ]) {
    const wrong = path === "/mcp" ? "http" : "mcp"
    for (const authorization of ["", "Bearer invalid", `Bearer xp_${wrong}_${"a".repeat(43)}`]) {
      const response = await request(path, {
        method,
        headers: { authorization },
        body: method === "POST" ? "{" : undefined
      })
      expect(response.status).toBe(401)
      expect(response.headers.get("www-authenticate")).toContain("Bearer")
    }
  }
  expect((await request("/mcp", { headers: { origin: "https://other.example.org" } })).status).toBe(403)
})

test("external print defaults and ranges work across files without loosening the web settings", async () => {
  const { printInput } = await import("@/api/printing")
  const { selectPages } = await import("@/api/print-files")
  const { settingsSchema } = await import("@x-printer/shared")
  const fileKeys = [crypto.randomUUID()]
  const input = { printer: "Front desk printer", fileKeys }
  expect(printInput.parse(input)).toEqual({
    ...input,
    paper: "A4",
    orientation: "landscape",
    copies: 1,
    range: "all",
    color: false,
    duplex: false,
    margin: 0
  })
  expect(printInput.safeParse({ fileKeys }).success).toBe(false)
  expect(printInput.safeParse({ ...input, copies: 0 }).success).toBe(false)
  expect(printInput.safeParse({ ...input, fileKeys: [] }).success).toBe(false)
  expect(printInput.safeParse({ ...input, fileKeys: ["jobs/path.pdf"] }).success).toBe(false)
  expect(
    settingsSchema.safeParse({
      kind: "pdf",
      paper: "A4",
      orientation: "portrait",
      copies: 2,
      color: false,
      duplex: false,
      margin: 0
    }).success
  ).toBe(false)
  expect(selectPages([2, 3], "all", 1)).toEqual([
    [0, 1],
    [0, 1, 2]
  ])
  expect(selectPages([2, 3], "2-3，5", 2)).toEqual([[1], [0, 2]])
  expect(() => selectPages([2], "1-3", 1)).toThrow("range")
  expect(() => selectPages([100, 100], "all", 3)).toThrow("pages")
})

test("server converts image bytes to printable PDFs and rejects disguised documents", async () => {
  const { normalizeFile } = await import("@/api/print-files")
  const { readPdf } = await import("@/api/submission")
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64"
  )
  for (const bytes of [png, await new Bun.Image(png).webp().bytes(), await new Bun.Image(png).jpeg().bytes()]) {
    const { data } = await normalizeFile(bytes)
    expect((await readPdf(data)).getPageCount()).toBe(1)
  }
  await expect(normalizeFile(Buffer.from("PK invalid"))).rejects.toThrow("file_type")
  await expect(normalizeFile(Buffer.from("%PDF-broken"))).rejects.toThrow("pdf")
})

test("admin cancellation requires the observed state and queued jobs only allow cancellation", () => {
  const id = "0123456789ABCDEF"
  expect(() => resolve(id, 1, "failed")).toThrow("invalid")
  expect(() => resolve(id, 1, "completed", "queued")).toThrow("invalid")
  expect(() => resolve(id, 1, "queued", "queued")).toThrow("invalid")
})

test("review requires both tracking and the original submission proof", async () => {
  const { allowTracking } = await import("@/api/cap")
  const { reviewInput } = await import("@/api/queue")
  const id = "0123456789ABCDEF"
  const { trackingToken } = await allowTracking(id)
  const decision = { attempt: 1, action: "requeue" }
  const send = (headers: Record<string, string>) =>
    request(`/jobs/${id}/resolve`, { method: "POST", headers, body: JSON.stringify(decision) })
  expect((await send({ "X-Job-Submission": crypto.randomUUID() })).status).toBe(403)
  expect((await send({ "X-Job-Token": trackingToken })).status).toBe(400)
  for (const body of [
    { action: "cancel" },
    { ...decision, attempt: 0 },
    { ...decision, action: "completed" },
    { ...decision, id }
  ]) {
    expect(reviewInput.safeParse(body).success).toBe(false)
  }
})

test("reload and cancellation need tracking plus the original submission proof", async () => {
  const { allowTracking } = await import("@/api/cap")
  const id = "AC000000000000FF"
  const { trackingToken } = await allowTracking(id)
  for (const route of ["confirm-reload", "cancel-reload"]) {
    const send = (headers: Record<string, string>) =>
      request(`/jobs/${id}/${route}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ attempt: 1, confirmed: true })
      })
    expect((await send({ "X-Job-Submission": crypto.randomUUID() })).status).toBe(403)
    expect((await send({ "X-Job-Token": trackingToken })).status).toBe(400)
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
  const events = [{ eventId: "a".repeat(32), code: "crash", occurredAt: new Date().toISOString() }]
  for (const detail of [
    " ",
    "x".repeat(513),
    "message\nstack",
    "invalid\x00text",
    "https://example.org/download?signature=private",
    "Authorization: Bearer private",
    `xp_${"a".repeat(43)}`
  ]) {
    const body = { deviceId: "office", events: [{ ...events[0], code: "printing", detail }] }
    expect((await send(JSON.stringify(body))).status).toBe(400)
  }
  for (const network of [
    { ip: "192.0.2.12" },
    { localIp: "192.0.2.256" },
    { localIp: "2001:db8::1%private" },
    { mac: "AA:BB:CC:DD:EE" },
    { mac: "00:11:22:33:44:55\nprivate" }
  ]) {
    expect((await send(JSON.stringify({ deviceId: "office", events, ...network }))).status).toBe(400)
  }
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

test("only a readable, faulted and identified Windows job can be removed", () => {
  const blocker = { id: 4, status: 0x2012, printed: 1, job: "AAAABBBBCCCCDDDD", ref: "e".repeat(32) }
  const windows = { status: 0, attributes: 0, blocker }
  expect(removableBlocker(windows)).toEqual(blocker)
  expect(removableBlocker({ ...windows, unreadable: true })).toBeUndefined()
  for (const status of [undefined, 0, 8, 16, 0x2000, 0x6, 0x82, 0x102, 0x802, 0x1002]) {
    expect(removableBlocker({ ...windows, blocker: { ...blocker, status } })).toBeUndefined()
  }
  for (const extra of [{ ref: undefined }, { job: undefined }]) {
    expect(removableBlocker({ ...windows, blocker: { ...blocker, ...extra } })).toBeUndefined()
  }
  const id = crypto.randomUUID()
  expect(removalResult.safeParse({ id, state: "accepted", error: 5 }).success).toBe(false)
  const removal = { ...blocker, id, spoolId: 4, requestedAt: 1000, version: 1, attempt: 1, jobState: "review" as const }
  expect(currentRemoval({ ...removal, state: "pending" }, 45999)?.state).toBe("pending")
  expect(currentRemoval({ ...removal, state: "pending" }, 46000)?.state).toBe("expired")
  expect(currentRemoval({ ...removal, state: "sent" }, 46000)?.state).toBe("unknown")
})

test("Windows queue reports use numeric flags and reject private spooler fields and forged audit events", async () => {
  const headers = { Authorization: `Bearer xp_${"a".repeat(43)}` }
  for (const extra of [{ title: "private" }, { owner: "someone" }, { status: -1 }, { ref: "arbitrary" }, { id: 0 }]) {
    const windows = { status: 2, attributes: 0, blocker: { id: 4, status: 0x2012, printed: 1, ...extra } }
    const body = JSON.stringify({
      deviceId: "station",
      enabled: true,
      printers: [{ name: "Office", color: false, duplex: false, fault: "attention", windows }]
    })
    expect((await request("/device/heartbeat", { method: "POST", headers, body })).status).toBe(400)
  }
  const body = JSON.stringify({
    deviceId: "station",
    events: [{ eventId: "a".repeat(32), code: "queue_removal", occurredAt: new Date().toISOString() }]
  })
  expect(
    (
      await request("/device/diagnostics", {
        method: "POST",
        headers: { ...headers, "content-length": String(body.length) },
        body
      })
    ).status
  ).toBe(400)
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
