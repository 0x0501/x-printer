import assert from "node:assert/strict"
import proxy from "@/edge"
import { jobClient, visitor } from "@x-printer/api/visitor"

const fake = {
  "X-Forwarded-For": "192.0.2.2",
  "X-Real-IP": "192.0.2.2",
  "X-Printer-Client-IP": "192.0.2.2",
  "X-Printer-Edge-IP": "192.0.2.2",
  "X-Printer-Edge-Region": "spoofed",
  "X-Printer-Edge-MAC": "01:02:03:04:05:06",
  "X-Printer-Edge-Timezone": "UTC",
  "CF-Connecting-IP": "203.0.113.19"
}

async function relay(headers: Record<string, string>, path = "/api/jobs") {
  const request = new Request(`https://print.example.org${path}`, {
    headers,
    ...(path === "/api/jobs" ? { method: "POST", body: "pdf" } : {})
  })
  Object.assign(request, { cf: { country: "TW", region: "Taipei", city: "Taipei", timezone: "Asia/Taipei" } })
  let forwarded: Request | undefined
  await proxy.fetch(request, {
    VPC_SERVICE: {
      async fetch(url, init) {
        forwarded = new Request(url, init)
        return new Response()
      }
    }
  })
  assert(forwarded)
  assert.equal(forwarded.headers.get("X-Printer-Client-IP"), null)
  forwarded.headers.set("X-Printer-Client-IP", "127.0.0.1")
  return forwarded
}

process.env.BEHIND_CADDY = "false"
const direct = visitor(new Headers(fake), "::ffff:127.0.0.1")
assert.equal(direct.ip, "127.0.0.1")
assert.equal(direct.region, null)
assert.equal(direct.mac, null)
process.env.BEHIND_CADDY = "true"
const caddy = visitor(
  new Headers({ "X-Printer-Client-IP": "192.0.2.2", "CF-Connecting-IP": "203.0.113.19" }),
  "127.0.0.1"
)
assert.equal(caddy.ip, "192.0.2.2")
assert.equal(caddy.region, null)
assert.equal(caddy.mac, null)
for (const [agent, expected] of [
  ["Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/143.0 Mobile Safari/537.36", "Android · Chrome"],
  ["Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) Version/17.1 Mobile Safari/604.1", "iPhone · Safari"],
  ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/142.0 Safari/537.36 Edg/142.0", "Windows · Edge"]
]) {
  assert.equal(jobClient(new Headers({ "User-Agent": agent }), direct).device, expected)
}
for (const ip of ["1.2.3.4, 192.0.2.1", "2a06:98c0:3600::103"]) {
  const request = await relay({ ...fake, "CF-Connecting-IP": ip })
  assert.throws(() => visitor(request.headers, "127.0.0.1"), { status: 400 })
}
for (const ip of ["", "240.0.0.1"]) {
  const request = await relay({ ...fake, "CF-Connecting-IP": ip })
  assert.equal(visitor(request.headers, "127.0.0.1").ip, "127.0.0.1")
}
const upload = await relay({
  ...fake,
  "User-Agent": "Windows Chrome/140",
  "Accept-Language": "en-US,en;q=0.9",
  "X-Print-Timezone": "Europe/London",
  "X-Printer-ID": "selected"
})
assert.equal(upload.method, "POST")
assert.equal(upload.redirect, "manual")
assert.equal(await upload.text(), "pdf")
assert.equal(upload.headers.get("X-Printer-ID"), "selected")
const source = visitor(upload.headers, "127.0.0.1")
assert.deepEqual(jobClient(upload.headers, source), {
  ip: "203.0.113.19",
  region: "TW / Taipei",
  timeZone: "Europe/London",
  mac: null,
  userAgent: "Windows Chrome/140",
  device: "Windows · Chrome",
  locale: "en-US"
})
assert.equal(jobClient(new Headers({ "X-Print-Timezone": "Invalid" }), source).timeZone, "Asia/Taipei")
for (const ip of ["2001:db8::7", "240.0.0.1"]) {
  const ipv6 = await relay({ ...fake, "CF-Connecting-IP": ip, "CF-Connecting-IPv6": "2001:db8::7" })
  assert.equal(visitor(ipv6.headers, undefined).ip, "2001:db8::7")
}
const download = await relay(fake, "/x-printer/jobs/test.pdf?X-Amz-Signature=abc&test=a%2Fb")
assert.equal(download.url, "http://print.example.org/x-printer/jobs/test.pdf?X-Amz-Signature=abc&test=a%2Fb")
assert.equal(download.headers.get("X-Printer-Edge-IP"), null)
assert.equal(download.headers.get("X-Printer-Edge-MAC"), null)
console.log("PASS direct peer, spoof protection, Worker relay, IPv6, location, browser metadata and signed URL")
