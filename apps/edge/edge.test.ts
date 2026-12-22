import { expect, test } from "bun:test"
import worker from "@/edge"

test("forward the device upgrade and discard untrusted proxy headers", async () => {
  const request = new Request("https://print.example.org/api/device/ws", {
    headers: {
      Upgrade: "websocket",
      Authorization: "Bearer test",
      "CF-Connecting-IP": "203.0.113.15",
      "X-Forwarded-For": "spoofed",
      "X-Printer-Edge-IP": "spoofed",
      "X-Printer-Edge-MAC": "spoofed"
    }
  })
  let forwarded: Request | undefined
  const upstream = new Response(null, { status: 401 })
  const result = await worker.fetch(request, {
    VPC_SERVICE: {
      async fetch(url, init) {
        forwarded = new Request(url, init)
        return upstream
      }
    }
  })
  expect(result).toBe(upstream)
  expect(forwarded?.url).toBe("http://print.example.org/api/device/ws")
  expect(forwarded?.headers.get("Upgrade")).toBe("websocket")
  expect(forwarded?.headers.get("Authorization")).toBe("Bearer test")
  expect(forwarded?.headers.get("X-Printer-Edge-IP")).toBe("203.0.113.15")
  expect(forwarded?.headers.has("X-Forwarded-For")).toBeFalse()
  expect(forwarded?.headers.has("X-Printer-Edge-MAC")).toBeFalse()
})

test("preserve the signed URL and pass the origin response through unchanged", async () => {
  const path = "/x-printer/jobs/123.pdf?X-Amz-Credential=test%2Fregion&X-Amz-Signature=abc"
  const upstream = new Response("PDF", { status: 206, headers: { "Content-Range": "bytes 1-3/42" } })
  let forwarded: Request | undefined
  const result = await worker.fetch(
    new Request(`https://other.example.org${path}`, {
      headers: { Range: "bytes=1-3", "X-Printer-Edge-IP": "spoofed" }
    }),
    {
      VPC_SERVICE: {
        async fetch(url, init) {
          forwarded = new Request(url, init)
          return upstream
        }
      }
    }
  )
  expect(forwarded?.url).toBe(`http://other.example.org${path}`)
  expect(forwarded?.redirect).toBe("manual")
  expect(forwarded?.headers.get("Host")).toBe("other.example.org")
  expect(forwarded?.headers.get("Range")).toBe("bytes=1-3")
  expect(forwarded?.headers.has("X-Printer-Edge-IP")).toBeFalse()
  expect(result).toBe(upstream)
})

test("return a non-cacheable 502 without exposing tunnel errors", async () => {
  const result = await worker.fetch(new Request("https://print.example.org/"), {
    VPC_SERVICE: {
      async fetch() {
        throw new Error("private origin details")
      }
    }
  })
  expect(result.status).toBe(502)
  expect(result.headers.get("Cache-Control")).toBe("no-store")
  expect(await result.text()).toBe("")
})
