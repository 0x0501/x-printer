import { isIP } from "node:net"
import type { JobClient } from "@x-printer/shared"
import { HttpError } from "@/api/http"

function text(value: string | null, limit: number) {
  return (
    value
      ?.replace(/[\x00-\x1f\x7f]/g, "")
      .trim()
      .slice(0, limit) || null
  )
}

function region(value: string | null) {
  try {
    return value ? text(decodeURIComponent(value), 200) : null
  } catch {
    return null
  }
}

function timeZone(value: string | null) {
  if (!value || value.length > 80) return null
  try {
    return new Intl.DateTimeFormat("en", { timeZone: value }).resolvedOptions().timeZone
  } catch {
    return null
  }
}

function address(value: string | null | undefined) {
  if (!value || !isIP(value)) return null
  if (isIP(value) === 4) return value
  if (value.includes("%")) return null
  const canonical = new URL(`http://[${value}]`).hostname.slice(1, -1)
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(canonical)
  if (!mapped) return canonical
  const high = parseInt(mapped[1], 16)
  const low = parseInt(mapped[2], 16)
  return [high >> 8, high & 255, low >> 8, low & 255].join(".")
}

export function visitor(headers: Headers, remote: string | undefined) {
  const peer = process.env.BEHIND_CADDY === "true" ? address(headers.get("x-printer-client-ip")) : null
  if (!peer || !headers.has("x-printer-edge-ip")) {
    return { ip: peer ?? address(remote), region: null, timeZone: null, mac: null }
  }
  const ip = address(headers.get("x-printer-edge-ip"))
  if (!ip || ip === "2a06:98c0:3600::103") throw new HttpError(400, "invalid")
  const mac = headers.get("x-printer-edge-mac")
  return {
    ip,
    region: region(headers.get("x-printer-edge-region")),
    timeZone: timeZone(headers.get("x-printer-edge-timezone")),
    mac: mac && /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(mac) ? mac.toUpperCase() : null
  }
}

export type Visitor = ReturnType<typeof visitor>

function deviceName(agent: string) {
  const platform = /iPhone|iPad|iPod|Android/i.exec(agent)?.[0] ?? /Windows|CrOS|Macintosh|Linux/i.exec(agent)?.[0]
  const browser = /Edg(?:A|iOS)?\//.test(agent)
    ? "Edge"
    : /Firefox|FxiOS/.test(agent)
      ? "Firefox"
      : /Chrome|CriOS/.test(agent)
        ? "Chrome"
        : /Safari/.test(agent)
          ? "Safari"
          : null
  return [platform === "Macintosh" ? "macOS" : platform, browser].filter(Boolean).join(" · ") || null
}

export function jobClient(headers: Headers, source: Visitor): JobClient {
  const userAgent = text(headers.get("user-agent"), 1024)
  return {
    ...source,
    userAgent,
    device: deviceName(userAgent ?? ""),
    timeZone: timeZone(headers.get("x-print-timezone")) ?? source.timeZone,
    locale: text(headers.get("accept-language")?.split(/[,;]/)[0] ?? null, 64)
  }
}
