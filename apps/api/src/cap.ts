import Cap from "@cap.js/server"
import "@/api/assets"
import wasmFile from "@cap.js/wasm/browser/cap_wasm_bg.wasm" with { type: "file" }
import widgetSource from "@cap.js/widget" with { type: "text" }
import { Hono } from "hono"
import { z } from "zod"
import { getOnly, json, postOnly } from "@/api/http"

const challengeCount = 50
const solution = z.object({
  token: z.string().regex(/^[0-9a-f]{50}$/),
  solutions: z.array(z.int().nonnegative()).length(challengeCount)
})

function expiringStore<Value>(expires: (value: Value) => number) {
  const entries = new Map<string, Value>()
  return {
    get(key: string) {
      const value = entries.get(key)
      if (value !== undefined && expires(value) > Date.now()) return value
      entries.delete(key)
    },
    async store(key: string, value: Value) {
      if (entries.size >= 4096) {
        const oldest = entries.keys().next()
        if (!oldest.done) entries.delete(oldest.value)
      }
      entries.set(key, value)
    },
    async take(key: string) {
      const value = entries.get(key)
      entries.delete(key)
      return value ?? null
    },
    async delete(key: string) {
      entries.delete(key)
    },
    async deleteExpired() {
      const now = Date.now()
      for (const [key, value] of entries) {
        if (expires(value) <= now) entries.delete(key)
      }
    }
  }
}

const challenges = expiringStore<Cap.ChallengeData>(data => data.expires)
const tokens = expiringStore<number>(expires => expires)
const tracking = expiringStore<{ id: string; expires: number }>(grant => grant.expires)
const trackingLifetime = 60 * 60 * 1000
const cap = new Cap({
  noFSState: true,
  storage: {
    challenges: { ...challenges, read: challenges.take },
    tokens: { ...tokens, get: tokens.take }
  }
})

const wasmPath = "/cap_wasm_bg.wasm"
const wasm = Bun.file(wasmFile)
const widget = `window.CAP_CUSTOM_WASM_URL = "/api/cap${wasmPath}";\n${widgetSource}`

export async function verifyCap(token: string): Promise<boolean> {
  if (typeof token !== "string" || !/^[0-9a-f]{16}:[0-9a-f]{30}$/.test(token)) return false
  return (await cap.validateToken(token)).success
}

export async function allowTracking(id: string) {
  const trackingToken = crypto.randomUUID()
  await tracking.store(trackingToken, { id, expires: Date.now() + trackingLifetime })
  return { id, trackingToken }
}

export function canTrack(id: string, token: string) {
  const grant = tracking.get(token)
  if (!grant || grant.id !== id) return false
  grant.expires = Date.now() + trackingLifetime
  return true
}

export const capRoutes = new Hono()

capRoutes.get(
  "/widget.js",
  getOnly,
  () => new Response(widget, { headers: { "Content-Type": "text/javascript; charset=utf-8" } })
)
capRoutes.get(wasmPath, getOnly, () => new Response(wasm, { headers: { "Content-Type": "application/wasm" } }))
capRoutes.post("/challenge", async () => json(await cap.createChallenge({ challengeCount })))

capRoutes.post("/redeem", async context => {
  const reader = context.req.raw.body?.getReader()
  if (!reader) return json({ success: false }, 400)
  const bytes = new Uint8Array(4096)
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (size + value.byteLength > bytes.length) {
      await reader.cancel()
      return json({ success: false }, 413)
    }
    bytes.set(value, size)
    size += value.byteLength
  }
  let body: unknown
  try {
    body = JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)))
  } catch {
    return json({ success: false }, 400)
  }
  const input = solution.safeParse(body)
  if (!input.success) return json({ success: false }, 400)
  const result = await cap.redeemChallenge(input.data)
  return json(result, result.success ? 200 : 403)
})

capRoutes.all("/challenge", postOnly)
capRoutes.all("/redeem", postOnly)
capRoutes.all("*", () => new Response(null, { status: 404 }))
