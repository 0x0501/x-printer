import { z } from "zod"

export class HttpError extends Error {
  constructor(public status: number, code: string) { super(code) }
}

export function failure(error: unknown) {
  if (error instanceof HttpError) return Response.json({ error: error.message }, { status: error.status })
  if (error instanceof z.ZodError || error instanceof SyntaxError) return Response.json({ error: "invalid" }, { status: 400 })
  console.error("Request failed", error instanceof Error ? error.name : "unknown")
  return Response.json({ error: "server" }, { status: 500 })
}
