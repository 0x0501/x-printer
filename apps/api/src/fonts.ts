import { lstat, readdir } from "node:fs/promises"
import { join } from "node:path"
import { checkEmbedding, fontTables, readFamily, type FontInfo } from "@x-printer/shared/trueType"

async function inspect(file: Bun.BunFile) {
  const header = new DataView(await file.slice(0, 4096).arrayBuffer())
  const tables = fontTables(header, file.size)
  async function table(name: string, limit: number) {
    const { offset, length } = tables.get(name)!
    return new DataView(await file.slice(offset, offset + Math.min(limit, length)).arrayBuffer())
  }
  const metrics = await table("OS/2", 64)
  checkEmbedding(metrics)
  const names = readFamily(await table("name", 256 * 1024))
  return { ...names, weight: metrics.getUint16(4), italic: Boolean(metrics.getUint16(62) & 1) }
}

export async function fontCatalogue(directory: string) {
  const files = new Map<string, string>()
  const fonts: FontInfo[] = []
  const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code !== "ENOENT") console.warn("Cannot read the optional fonts directory", error.code)
    return []
  })
  for (const entry of entries) {
    if (!entry.isFile() || !/\.ttf$/i.test(entry.name)) continue
    const path = join(directory, entry.name)
    try {
      const file = Bun.file(path)
      const info = await inspect(file)
      const version = Bun.hash(`${entry.name}:${file.size}:${file.lastModified}`).toString(16)
      const url = `/api/fonts/${version}.ttf`
      fonts.push({ ...info, url })
      files.set(url, path)
    } catch (error) {
      console.warn(`Skipping ${entry.name}`, error instanceof Error ? error.message : error)
    }
  }
  return async (method: string, path: string) => {
    if (method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET" } })
    if (path === "/api/fonts") return Response.json(fonts, { headers: { "Cache-Control": "no-store" } })
    const file = files.get(path)
    if (!file || !(await lstat(file).catch(() => null))?.isFile()) return new Response(null, { status: 404 })
    return new Response(Bun.file(file), {
      headers: {
        "Content-Type": "font/ttf",
        "Cache-Control": "private, max-age=86400",
        "Cross-Origin-Resource-Policy": "same-origin",
        "X-Content-Type-Options": "nosniff"
      }
    })
  }
}
