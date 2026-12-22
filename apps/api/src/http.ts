import type { BunWebSocketData } from "@hono/bun"
import type { MiddlewareHandler } from "hono"
import { z } from "zod"
import type { Visitor } from "@/api/visitor"

export type ApiEnv = { Bindings: { source: Visitor; server: Bun.Server<BunWebSocketData> } }

export const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } })
export const ok = () => json({ ok: true })
export const postOnly = () => new Response(null, { status: 405, headers: { Allow: "POST" } })
export const getOnly: MiddlewareHandler = async (context, next) => {
  if (context.req.method !== "GET") return context.notFound()
  await next()
}
export const idSchema = z.string().regex(/^[0-9A-F]{16}$/)

export class HttpError extends Error {
  constructor(
    public status: number,
    code: string
  ) {
    super(code)
  }
}

export function failure(error: unknown) {
  if (error instanceof HttpError && error.status === 429)
    return Response.json({ error: error.message }, { status: 429, headers: { "Retry-After": "60" } })
  if (error instanceof HttpError) return Response.json({ error: error.message }, { status: error.status })
  if (error instanceof z.ZodError || error instanceof SyntaxError)
    return Response.json({ error: "invalid" }, { status: 400 })
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error
  const code = cause instanceof Error && "code" in cause ? cause.code : undefined
  console.error("Request failed", cause instanceof Error ? cause.name : "unknown", code ?? "")
  return Response.json({ error: "server" }, { status: 500 })
}
