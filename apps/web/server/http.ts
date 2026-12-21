import { z } from "zod"

export class HttpError extends Error {
  constructor(
    public status: number,
    code: string
  ) {
    super(code)
  }
}

export function failure(error: unknown) {
  if (error instanceof HttpError) return Response.json({ error: error.message }, { status: error.status })
  if (error instanceof z.ZodError || error instanceof SyntaxError)
    return Response.json({ error: "invalid" }, { status: 400 })
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error
  const code = cause instanceof Error && "code" in cause ? cause.code : undefined
  console.error("Request failed", cause instanceof Error ? cause.name : "unknown", code ?? "")
  return Response.json({ error: "server" }, { status: 500 })
}
