type Incoming = Request & {
  cf?: { country?: string; region?: string; city?: string; timezone?: string }
}

type Env = {
  VPC_SERVICE: { fetch(url: URL, init: RequestInit): Promise<Response> }
}

export default {
  async fetch(request: Incoming, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const headers = new Headers(request.headers)
    for (const name of request.headers.keys()) {
      if (
        name.startsWith("x-printer-edge-") ||
        name === "x-printer-client-ip" ||
        name === "x-printer-peer" ||
        name === "x-real-ip" ||
        name === "forwarded" ||
        name.startsWith("x-forwarded-")
      )
        headers.delete(name)
    }
    headers.set("host", url.hostname)
    if (url.pathname.startsWith("/api/") && url.pathname !== "/api/health") {
      const connecting = headers.get("cf-connecting-ip") ?? ""
      const ip = /^(24\d|25[0-5])\./.test(connecting) ? headers.get("cf-connecting-ipv6") : connecting
      if (ip) headers.set("x-printer-edge-ip", ip)
      if (url.pathname === "/api/jobs" && request.method === "POST") {
        const { country, region, city, timezone } = request.cf ?? {}
        const location = [...new Set([country, region, city].filter(Boolean))].join(" / ")
        if (location) headers.set("x-printer-edge-region", encodeURIComponent(location))
        if (timezone) headers.set("x-printer-edge-timezone", timezone)
      }
    }
    url.protocol = "http:"
    try {
      return await env.VPC_SERVICE.fetch(url, {
        method: request.method,
        headers,
        body: request.body,
        redirect: "manual"
      })
    } catch {
      return new Response(null, { status: 502, headers: { "Cache-Control": "no-store" } })
    }
  }
}
