import assert from "node:assert/strict"
import { degrees, PDFDocument, rgb } from "pdf-lib"
import type postgres from "postgres"
import { bucket } from "@/api/storage"

export async function checkExternalPrinting(
  origin: string,
  database: postgres.Sql,
  printer: string,
  tokens: { mcp: string; http: string; other: string; device: string; deviceId: string; simulatorName: string },
  startFault: (fault: string) => Promise<Bun.Subprocess>
) {
  const post = (path: string, token: string, data: object, headers?: Record<string, string>) =>
    fetch(`${origin}/api/${path}`, {
      method: "POST",
      body: JSON.stringify(data),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...headers }
    })
  const rest = (path: string, token = tokens.http, method = "GET") =>
    fetch(`${origin}/api/v1/${path}`, { method, headers: { Authorization: `Bearer ${token}` } })
  const rpcResponse = (method: string, params: { name?: string; [key: string]: unknown }, legacy = false) => {
    const version = legacy ? "2025-11-25" : "2026-07-28"
    const request = {
      ...params,
      _meta: legacy
        ? undefined
        : {
            "io.modelcontextprotocol/protocolVersion": version,
            "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
            "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } }
          }
    }
    return post(
      "mcp",
      tokens.mcp,
      { id: 1, jsonrpc: "2.0", method, params: request },
      {
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": version,
        ...(!legacy && { "Mcp-Method": method }),
        ...(!legacy && params.name && { "Mcp-Name": params.name })
      }
    )
  }
  const rpc = async (...args: Parameters<typeof rpcResponse>) => {
    const response = await rpcResponse(...args)
    const text = await response.text()
    assert.equal(response.status, 200, text)
    const payload = JSON.parse(/^data: (.*)$/m.exec(text)?.[1] ?? text)
    assert(!payload.error, JSON.stringify(payload.error))
    return payload.result
  }
  const call = (name: string, args: object, legacy = false) => rpc("tools/call", { name, arguments: args }, legacy)
  assert.equal((await post("mcp", tokens.http, {})).status, 401)
  assert.equal((await rest("printers", tokens.mcp)).status, 401)
  const discovery = await rpc("server/discover", {})
  assert(discovery.supportedVersions.includes("2026-07-28"))
  const handshake = await rpc(
    "initialize",
    {
      clientInfo: { name: "test", version: "1" },
      protocolVersion: "2025-11-25",
      capabilities: {}
    },
    true
  )
  assert.equal(handshake.protocolVersion, "2025-11-25")
  assert.deepEqual(discovery._meta["io.modelcontextprotocol/serverInfo"], handshake.serverInfo)
  assert(handshake.serverInfo.description)
  assert.equal(handshake.instructions, discovery.instructions)
  assert.match(discovery.instructions, /get_print_progress immediately/)
  assert.match(discovery.instructions, /while queued, leased or printing/)
  assert.match(discovery.instructions, /resolve_print_job/)
  const tools = (await rpc("tools/list", {})).tools
  assert.equal(tools.length, 9)
  assert.deepEqual((await rpc("tools/list", {}, true)).tools, tools)
  for (const tool of tools) {
    assert(tool.title && tool.description)
    assert.equal(tool.outputSchema.type, "object")
    assert.equal(
      tool.annotations.readOnlyHint,
      ["list_printers", "get_printer_status", "list_print_jobs", "get_print_progress"].includes(tool.name)
    )
  }
  const submit = tools.find((tool: { name: string }) => tool.name === "print_files")
  assert.match(submit.description, /get_print_progress immediately/)
  assert.match(submit.description, /while queued, leased or printing/)
  const resolve = tools.find((tool: { name: string }) => tool.name === "resolve_print_job")
  assert.deepEqual(resolve.inputSchema.required, ["id", "attempt"])
  assert.match(resolve.inputSchema.properties.action.description, /[Oo]mit/)
  assert.equal(submit.annotations.idempotentHint, false)
  assert.deepEqual(submit.inputSchema.required, ["fileKeys"])
  assert.equal(submit.inputSchema.properties.orientation.default, "landscape")
  assert.equal(submit.inputSchema.properties.color.default, false)
  const layout = submit.inputSchema.properties.layout
  assert.deepEqual(layout.properties.vertical.enum, ["top", "center", "bottom"])
  assert.deepEqual(layout.properties.rotation.enum, [0, 90, 180, 270])
  assert.equal(layout.additionalProperties, false)
  assert.equal(submit.inputSchema.properties.requestId.format, "uuid")
  assert.deepEqual(submit.outputSchema.required, ["id"])
  const available = await (await rest("printers")).json()
  assert.deepEqual(
    available.printers.map((item: { name: string }) => item.name),
    [printer]
  )
  assert.deepEqual((await call("list_printers", {}, true)).structuredContent, available)
  const all = await (await rest("printers", tokens.other)).json()
  assert.deepEqual(all.printers.map((item: { name: string }) => item.name).sort(), ["Private", printer].sort())
  assert.equal((await rest("printers/Private", tokens.other)).status, 200)
  await database`UPDATE printers SET enabled=false WHERE name='Private'`
  assert.deepEqual(await (await rest("printers", tokens.other)).json(), available)
  assert.equal((await rest("printers/Private", tokens.other)).status, 404)
  await database`UPDATE printers SET enabled=true WHERE name='Private'`
  assert.equal((await rest("printers/Private")).status, 404)
  const hidden = await call("get_printer_status", { printer: "Private" })
  assert.equal(hidden.isError, true)
  assert.equal(hidden.content[0].text, "printer_missing")
  assert.match(hidden.content[1].text, /list_printers/)
  const status = await (await rest(`printers/${encodeURIComponent(printer)}`)).json()
  assert(status.online)
  assert.deepEqual((await call("get_printer_status", { printer })).structuredContent, status)
  const pdf = await PDFDocument.create()
  const rotated = pdf.addPage([400, 600])
  rotated.setRotation(degrees(90))
  rotated.drawRectangle({ x: 0, y: 0, width: 100, height: 300 })
  const invoice = pdf.addPage([640, 460])
  invoice.setCropBox(20, 30, 600, 400)
  const red = rgb(0.7, 0.08, 0.08)
  invoice.drawRectangle({ x: 32, y: 42, width: 576, height: 376, borderWidth: 2, borderColor: red })
  invoice.drawText("Sample invoice", { x: 228, y: 376, size: 20, color: red })
  invoice.drawLine({ start: { x: 32, y: 350 }, end: { x: 608, y: 350 }, color: red })
  invoice.drawText("Item 01", { x: 50, y: 320, size: 14 })
  invoice.drawText("Total  100.00", { x: 492, y: 62, size: 14 })
  const bytes = await pdf.save()
  const files = [new File([new Uint8Array(bytes)], "test.pdf"), Bun.file("public/favicon.png")]
  const form = new FormData()
  for (const file of files) form.append("files", file, file.name)
  const upload = await fetch(`${origin}/api/v1/files`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tokens.http}` },
    body: form
  })
  assert.equal(upload.status, 201)
  const uploaded = (await upload.json()).files
  const fileKeys = uploaded.map((file: { key: string }) => file.key)
  assert.deepEqual(
    uploaded.map((file: { pages: number }) => file.pages),
    [2, 1]
  )
  const uploadKey = async (id: string) => {
    const [row] = await database`SELECT object_key FROM api_uploads WHERE id=${id}`
    return row.object_key as string
  }
  const pdfKey = await uploadKey(fileKeys[0])
  const imageKey = await uploadKey(fileKeys[1])
  assert.notEqual(pdfKey, imageKey)
  const image = await PDFDocument.load(await bucket.file(imageKey).arrayBuffer())
  assert.equal(image.getPageCount(), 1)
  const modified = (key: string) =>
    bucket
      .file(key)
      .stat()
      .then(info => info.lastModified.getTime())
  const originalTimes = await Promise.all([modified(pdfKey), modified(imageKey)])
  assert.equal((await post("v1/jobs", tokens.other, { fileKeys, printer })).status, 404)
  const ownUpload = await post("v1/files", tokens.other, {
    files: [{ name: "test.pdf", data: Buffer.from(bytes).toString("base64") }]
  })
  assert.equal(ownUpload.status, 201)
  const httpRequestId = crypto.randomUUID()
  const retryHeaders = { "Idempotency-Key": httpRequestId }
  const ownJob = await post(
    "v1/jobs",
    tokens.other,
    {
      printer: "Private",
      fileKeys: [(await ownUpload.json()).files[0].key]
    },
    retryHeaders
  )
  assert.equal(ownJob.status, 201)
  const ownPath = `jobs/${(await ownJob.json()).id}`
  assert.equal((await (await rest(ownPath, tokens.other)).json()).destination, "Private")
  assert.equal((await (await rest(ownPath, tokens.other, "DELETE")).json()).cancelled, true)
  const missingPrinter = await post("v1/jobs", tokens.http, { fileKeys })
  assert.equal(missingPrinter.status, 400)
  assert.deepEqual(await missingPrinter.json(), { error: "invalid" })
  assert.equal((await post("v1/jobs", tokens.http, { fileKeys, printer: "Private" })).status, 404)
  assert.equal((await post("v1/jobs", tokens.http, { fileKeys, printer, range: "4" })).status, 400)
  const overflow = await post("v1/jobs", tokens.http, { fileKeys, printer, layout: { offsetY: 5 } })
  assert.equal(overflow.status, 400)
  assert.deepEqual(await overflow.json(), { error: "layout_out_of_bounds" })
  const historyPath = `jobs?requestId=${httpRequestId}`
  assert.deepEqual(await (await rest(historyPath)).json(), { jobs: [] })
  for (const query of ["requestId=bad", "limit=51", "limit=0", "limit=1.5", "unknown=1"]) {
    assert.equal((await rest(`jobs?${query}`)).status, 400)
  }
  const input = {
    fileKeys,
    printer,
    copies: 3,
    range: "2-3",
    paper: "A5",
    orientation: "portrait",
    layout: { horizontal: "right", width: 90.5, scale: 80, offsetX: -2, rotation: 90 }
  }
  assert.equal((await post("v1/jobs", tokens.http, input, { "Idempotency-Key": "bad" })).status, 400)
  const created = await Promise.all(
    Array.from({ length: 10 }, (_, index) =>
      post("v1/jobs", tokens.http, input, {
        "Idempotency-Key": index % 2 ? httpRequestId.toUpperCase() : httpRequestId
      })
    )
  )
  for (const response of created) assert.equal(response.status, 201)
  await created[0].body?.cancel()
  const { jobs } = await (await rest(historyPath)).json()
  assert.equal(jobs.length, 1)
  const { id } = jobs[0]
  assert.equal(jobs[0].requestId, httpRequestId)
  for (const response of created.slice(1)) assert.deepEqual(await response.json(), { id })
  const conflict = await post("v1/jobs", tokens.http, { ...input, copies: 2 }, retryHeaders)
  assert.equal(conflict.status, 409)
  assert.deepEqual(await conflict.json(), { error: "submission_conflict" })
  const other = await (await rest(historyPath, tokens.other)).json()
  assert.equal(other.jobs.length, 1)
  assert.equal(ownPath, `jobs/${other.jobs[0].id}`)
  assert.notEqual(other.jobs[0].id, id)
  const path = `jobs/${id}`
  const job = await (await rest(path)).json()
  assert.equal(job.pages, 2)
  assert.equal(job.copies, 3)
  assert.equal(job.destination, printer)
  assert.equal((await rest(path, tokens.other)).status, 404)
  assert.equal((await rest(path, tokens.other, "DELETE")).status, 404)
  const decision = { attempt: 1, action: "requeue" }
  assert.equal((await post(`v1/${path}/resolve`, tokens.other, decision)).status, 404)
  assert.equal((await post(`v1/${path}/resolve`, tokens.http, decision)).status, 409)
  assert.equal((await call("get_print_progress", { id })).isError, true)
  const [{ api_key_id: keyId, target }] = await database`SELECT api_key_id, target FROM print_jobs WHERE id=${id}`
  await database`UPDATE api_keys SET printer_ids=ARRAY(SELECT id FROM printers WHERE name='Private') WHERE id=${keyId}`
  assert.equal((await rest(path)).status, 404)
  assert.deepEqual(await (await rest(historyPath)).json(), { jobs: [] })
  assert.equal((await rest(path, tokens.http, "DELETE")).status, 404)
  assert.equal((await post(`v1/${path}/resolve`, tokens.http, decision)).status, 404)
  await database`UPDATE api_keys SET printer_ids=ARRAY[${target}::uuid] WHERE id=${keyId}`
  const [row] = await database`SELECT object_key FROM print_jobs WHERE id=${id}`
  const output = await PDFDocument.load(await bucket.file(row.object_key).arrayBuffer())
  assert.equal(output.getPageCount(), 2)
  assert.equal(Math.round(output.getPage(0).getWidth()), 420)
  const device = (method: string, data: object) =>
    post(`device/${method}`, tokens.device, { deviceId: tokens.deviceId, ...data })
  const claim = async () => (await (await device("claim", { printers: [tokens.simulatorName] })).json()).job
  const claims = await Promise.all(Array.from({ length: 10 }, claim))
  const [leased] = claims.filter(Boolean)
  assert.equal(claims.filter(Boolean).length, 1)
  assert.equal(leased.id, id)
  assert.deepEqual(leased.settings.layout, input.layout)
  const cancellations = await Promise.all(Array.from({ length: 10 }, () => rest(path, tokens.http, "DELETE")))
  for (const response of cancellations)
    assert.deepEqual(await response.json(), { id, cancelled: true, state: "cancelled" })
  assert.deepEqual(await (await post("v1/jobs", tokens.http, input, retryHeaders)).json(), { id })
  assert.equal((await (await rest(historyPath)).json()).jobs[0].state, "cancelled")
  assert.equal((await device("event", { id, lease: leased.lease, state: "printing" })).status, 409)
  const saved = await call("upload_files", {
    files: [
      { name: "photo.png", data: Buffer.from(await files[1].arrayBuffer()).toString("base64") },
      { name: "test.pdf", data: Buffer.from(bytes).toString("base64") }
    ]
  })
  assert.deepEqual(JSON.parse(saved.content[0].text), saved.structuredContent)
  const [photo, report] = saved.structuredContent.files
  assert.notEqual(report.key, fileKeys[0])
  assert.notEqual(photo.key, fileKeys[1])
  assert.equal(await uploadKey(report.key), pdfKey)
  assert.equal(await uploadKey(photo.key), imageKey)
  assert.deepEqual(await Promise.all([modified(pdfKey), modified(imageKey)]), originalTimes)
  assert.equal((await post("v1/jobs", tokens.http, { fileKeys: [report.key], printer })).status, 404)
  console.log("PASS MCP and HTTP share stored PDFs and images without rewriting files or sharing access")
  const { requestId } = saved.structuredContent
  assert(requestId)
  assert.deepEqual((await call("list_print_jobs", {})).structuredContent.jobs, [])
  assert.deepEqual([photo.name, photo.pages, report.name, report.pages], ["photo.png", 1, "test.pdf", 2])
  const args = { fileKeys: [report.key] }
  const outOfRange = await call("print_files", { ...args, printer, range: "3" })
  assert.equal(outOfRange.isError, true)
  assert.equal(outOfRange.content[0].text, "range")
  assert.match(outOfRange.content[1].text, /fileKeys/)
  const clipped = await call("print_files", { ...args, printer, layout: { vertical: "top", offsetY: -1 } })
  assert.equal(clipped.isError, true)
  assert.equal(clipped.content[0].text, "layout_out_of_bounds")
  assert.match(clipped.content[1].text, /layout.scale/)
  const legacyPrompt = await call("print_files", args, true)
  assert.equal(legacyPrompt.isError, true)
  assert.match(legacyPrompt.content[0].text, /^printer_required\. Ask the user which printer to use\./)
  const prompt = await call("print_files", args)
  assert.equal(prompt.resultType, "input_required")
  const { message, requestedSchema } = prompt.inputRequests.choice.params
  assert.equal(message, "Which printer would you like to use?")
  assert.equal(requestedSchema.properties.printer.title, "Printer")
  assert.deepEqual(requestedSchema.properties.printer.enum, [printer])
  const declined = await rpc("tools/call", {
    name: "print_files",
    arguments: args,
    inputResponses: { choice: { action: "decline" } }
  })
  assert.equal(declined.isError, true)
  assert.equal(declined.content[0].text, "selection_cancelled")
  assert.equal(await claim(), null)
  const accepted = await rpc("tools/call", {
    name: "print_files",
    arguments: args,
    inputResponses: { choice: { action: "accept", content: { printer } } }
  })
  const ticket = accepted.structuredContent
  assert.equal((await call("get_print_progress", ticket)).structuredContent.state, "queued")
  assert.equal((await call("cancel_print", ticket)).structuredContent.cancelled, true)
  assert.deepEqual((await call("cancel_print", ticket, true)).structuredContent, {
    ...ticket,
    cancelled: true,
    state: "cancelled"
  })
  const concurrent = { ...args, printer, requestId: crypto.randomUUID() }
  const responses = await Promise.all(
    Array.from({ length: 10 }, (_, index) => call("print_files", concurrent, index % 2 === 0))
  )
  const next = responses[0].structuredContent
  assert(next.id)
  for (const response of responses) assert.deepEqual(response.structuredContent, next)
  const recent = (await call("list_print_jobs", { printer }, true)).structuredContent.jobs
  assert.deepEqual(
    recent.map((job: { id: string }) => job.id),
    [next.id, ticket.id]
  )
  assert.equal(recent[1].requestId, null)
  assert.equal(recent[1].state, "cancelled")
  const printing = await claim()
  assert.equal(printing.id, next.id)
  assert.equal(printing.settings.paper, "A4")
  assert.equal(printing.settings.copies, 1)
  assert.equal(printing.settings.orientation, "landscape")
  assert.equal(printing.settings.color, false)
  const event = { id: next.id, lease: printing.lease }
  assert((await device("event", { ...event, state: "printing" })).ok)
  assert.equal((await call("cancel_print", next)).structuredContent.cancelled, false)
  const waiting = (await call("print_files", { ...args, printer })).structuredContent
  assert.equal((await call("get_print_progress", waiting)).structuredContent.ahead, 1)
  assert.equal((await call("cancel_print", waiting)).structuredContent.cancelled, true)
  const cancelled = (await call("get_print_progress", waiting)).structuredContent
  assert.equal(cancelled.state, "cancelled")
  assert.equal(cancelled.ahead, 0)
  const receipts = await Promise.all(
    Array.from({ length: 10 }, () => device("event", { ...event, state: "completed" }))
  )
  for (const receipt of receipts) assert(receipt.ok)
  assert.equal((await call("get_print_progress", next)).structuredContent.state, "completed")
  assert.deepEqual((await call("print_files", { ...concurrent, copies: 1, color: false })).structuredContent, next)
  assert.equal(await claim(), null)
  console.log("PASS REST, MCP discovery and handshake, private files, printer selection, printing and cancellation")
  const held = (await call("print_files", { ...args, printer, color: false })).structuredContent
  const behind = await (await post("v1/jobs", tokens.http, input)).json()
  const pending = (await call("print_files", { ...args, printer, color: true })).structuredContent
  async function sendForReview(id: string, color: boolean) {
    const ticket = await claim()
    assert.equal(ticket.id, id)
    assert.equal(ticket.settings.color, color)
    const event = { id, lease: ticket.lease }
    for (const state of ["printing", "renew", "review", "review"]) {
      assert((await device("event", { ...event, state, detail: state === "review" ? "reconciliation" : null })).ok)
    }
    return event
  }
  const first = await sendForReview(held.id, false)
  const progressPath = `jobs/${behind.id}`
  await database`UPDATE printers SET ready=false, fault='attention' WHERE id=${target}`
  const blocked = await (await rest(progressPath)).json()
  assert.equal(blocked.blockedByReview, true)
  assert.equal(blocked.printerProblem, "attention")
  assert.equal(blocked.ahead, 1)
  assert(!JSON.stringify(blocked).includes(held.id))
  const review = (await call("get_print_progress", held)).structuredContent
  assert.equal(review.state, "review")
  assert.equal(review.attempt, 1)
  assert.equal(review.printerProblem, "attention")
  assert.deepEqual(
    review.events.map((event: { state: string }) => event.state),
    ["queued", "leased", "printing", "review"]
  )
  assert.equal(review.events.at(-1).reason, "reconciliation")
  const pendingJob = (await call("get_print_progress", pending)).structuredContent
  assert.equal(pendingJob.state, "queued")
  assert.equal(pendingJob.blockedByReview, true)
  assert.equal((await call("resolve_print_job", { ...pending, attempt: 1 })).content[0].text, "stale")
  assert.equal((await call("resolve_print_job", { ...behind, attempt: 1 })).content[0].text, "missing")
  const current = { ...held, attempt: review.attempt }
  const fallback = await call("resolve_print_job", current, true)
  assert.equal(fallback.isError, true)
  assert.equal(fallback.content[0].text, "review_required")
  assert.match(fallback.content[1].text, /[Aa]sk the user/)
  async function requestReview(job: { id: string; attempt: number }) {
    const prompt = await call("resolve_print_job", job)
    assert.equal(prompt.resultType, "input_required", JSON.stringify(prompt))
    const [key] = Object.keys(prompt.inputRequests)
    const { message, requestedSchema } = prompt.inputRequests[key].params
    assert(message.includes(job.id) && message.includes("Windows"))
    assert.deepEqual(requestedSchema.properties.action.enum, ["mark_printed", "requeue", "cancel"])
    assert.deepEqual(requestedSchema.required, ["action"])
    return (response: object, args: object = job) =>
      rpc("tools/call", { name: "resolve_print_job", arguments: args, inputResponses: { [key]: response } })
  }
  const answer = await requestReview(current)
  const requeue = { action: "accept", content: { action: "requeue" } }
  for (const response of [
    { action: "cancel" },
    { action: "decline" },
    { action: "accept", content: { action: "bad" } }
  ]) {
    assert.equal((await answer(response)).content[0].text, "review_unconfirmed")
  }
  assert.equal((await answer({ action: "decline" }, { ...current, action: "cancel" })).isError, true)
  assert.deepEqual((await call("get_print_progress", held)).structuredContent, review)
  const retries = await Promise.all([answer(requeue), call("resolve_print_job", { ...held, ...decision }, true)])
  assert.equal(retries.filter(result => result.structuredContent?.state === "queued").length, 1)
  assert.equal(retries.filter(result => result.isError && result.content[0].text === "stale").length, 1)
  const requeued = (await call("get_print_progress", held)).structuredContent
  assert.equal(requeued.state, "queued")
  assert.equal(requeued.events.at(-1).source, "mcp")
  const stillWaiting = await (await rest(progressPath)).json()
  assert.equal(stillWaiting.blockedByReview, false)
  assert.equal(stillWaiting.printerProblem, "attention")
  assert.equal(await claim(), null)
  await database`UPDATE printers SET ready=true, fault=null WHERE id=${target}`
  assert.equal((await device("event", { ...first, state: "completed" })).status, 409)
  await sendForReview(held.id, false)
  assert((await call("resolve_print_job", { ...held, ...decision })).isError)
  assert.equal((await answer(requeue)).content[0].text, "stale")
  assert.equal((await answer(requeue, { ...held, attempt: 2 })).isError, true)
  assert.equal(
    (await call("resolve_print_job", { ...held, attempt: 2, action: "mark_printed" })).structuredContent.state,
    "completed"
  )
  await sendForReview(behind.id, false)
  assert.equal((await post(`v1/${progressPath}/resolve`, tokens.other, decision)).status, 404)
  const closed = await post(`v1/${progressPath}/resolve`, tokens.http, { attempt: 1, action: "cancel" })
  assert.deepEqual(await closed.json(), { id: behind.id, state: "cancelled" })
  const activity = (await (await rest(progressPath)).json()).events
  assert.equal(activity.at(-2).reason, "reconciliation")
  assert.equal(activity.at(-1).source, "http")
  await sendForReview(pending.id, true)
  assert.equal((await answer(requeue, { ...pending, attempt: 1 })).content[0].text, "review_unconfirmed")
  const cancelReview = await requestReview({ ...pending, attempt: 1 })
  const cancelledReview = await cancelReview({ action: "accept", content: { action: "cancel" } })
  assert.equal(cancelledReview.structuredContent.state, "cancelled")
  const resolved = (await call("get_print_progress", pending)).structuredContent
  assert.equal(resolved.state, "cancelled")
  assert.equal(resolved.events.at(-1).source, "mcp")
  console.log("PASS owner-scoped review forms, chat fallback, FIFO blockers, concurrent requeue and retained history")
  const manual = { printer, fileKeys, manualDuplex: true, copies: 2 }
  const submitManual = (patch: object = {}) => post("v1/jobs", tokens.http, { ...manual, ...patch })
  for (const patch of [
    { duplex: true },
    { manualDuplex: false, reloadOrder: "same" },
    { pageSubset: "even", range: "1" }
  ])
    assert.equal((await submitManual(patch)).status, 400)
  const twoPass = await (await submitManual()).json()
  const confirmPath = `v1/jobs/${twoPass.id}/confirm-reload`
  const confirmed = { attempt: 1, confirmed: true }
  const getPass = async (id: string, generation: number, length: number) => {
    const pass = await claim()
    assert.equal(pass.id, id)
    assert.equal(pass.reprint, generation)
    assert.equal(pass.settings.duplex, false)
    assert.equal(pass.settings.copies, 1)
    const data = await (await fetch(pass.url)).arrayBuffer()
    assert.equal(new Bun.CryptoHasher("sha256").update(data).digest("hex"), pass.sha256)
    const pdf = await PDFDocument.load(data)
    assert.equal(pdf.getPageCount(), length)
    const report = (state: string) => device("event", { id, lease: pass.lease, state })
    assert((await report("printing")).ok)
    return { pdf, report }
  }
  const fronts = await getPass(twoPass.id, 0, 4)
  assert.equal((await post(confirmPath, tokens.http, confirmed)).status, 409)
  assert((await fronts.report("completed")).ok)
  const queued = await (await submitManual({ range: "even", copies: 1 })).json()
  const nextProgress = await (await rest(`jobs/${queued.id}`)).json()
  assert.equal(nextProgress.ahead, 1)
  assert.equal(nextProgress.blockedByReload, true)
  assert.equal(nextProgress.blockedByReview, false)
  assert.equal(nextProgress.pages, 1)
  assert.equal(nextProgress.manualDuplex, null)
  assert.equal(await claim(), null)
  assert.equal((await post(confirmPath, tokens.other, confirmed)).status, 404)
  assert.equal((await post(confirmPath, tokens.http, { attempt: 1 })).status, 400)
  assert.equal((await post(confirmPath, tokens.http, { ...confirmed, attempt: 2 })).status, 409)
  const confirms = await Promise.all(Array.from({ length: 10 }, () => post(confirmPath, tokens.http, confirmed)))
  assert.equal(confirms.filter(r => r.ok).length, 1)
  assert.equal(confirms.filter(r => r.status === 409).length, 9)
  const backs = await getPass(twoPass.id, 1, 4)
  assert.deepEqual(
    backs.pdf.getPages().map(page => !!page.node.Contents()),
    [false, true, false, true]
  )
  assert.equal((await fronts.report("completed")).status, 409)
  assert((await backs.report("review")).ok)
  assert.equal(
    (await post(`v1/jobs/${twoPass.id}/resolve`, tokens.http, { attempt: 2, action: "requeue" })).status,
    200
  )
  const retry = await getPass(twoPass.id, 2, 4)
  assert.deepEqual(
    retry.pdf.getPages().map(page => !!page.node.Contents()),
    [false, true, false, true]
  )
  assert((await retry.report("completed")).ok)
  assert.equal((await (await rest(`jobs/${twoPass.id}`)).json()).state, "completed")
  const single = await getPass(queued.id, 0, 1)
  assert((await single.report("completed")).ok)
  assert.equal((await (await rest(`jobs/${queued.id}`)).json()).state, "completed")
  console.log(
    "PASS HTTP duplex, blank backs per copy, parity, FIFO, authorization, concurrent confirmations and back-only retry"
  )
  const request = {
    printer,
    fileKeys: [report.key, photo.key],
    manualDuplex: true,
    pageSubset: "odd",
    reloadOrder: "same"
  }
  const mcpJob = (await call("print_files", request)).structuredContent
  const reload = "confirm_paper_reload"
  const confirmation = { ...mcpJob, attempt: 1 }
  const firstSide = await getPass(mcpJob.id, 0, 1)
  assert((await firstSide.report("review")).ok)
  assert.equal(
    (await call("resolve_print_job", { ...confirmation, action: "mark_printed" })).structuredContent.state,
    "awaiting_reload"
  )
  const tracking = (await call("get_print_progress", mcpJob)).structuredContent
  assert.deepEqual(tracking.manualDuplex, { side: "front", sheets: 1, reloadOrder: "same" })
  assert.equal((await call(reload, confirmation, true)).content[0].text, "reload_required")
  const formResult = await call(reload, confirmation)
  assert.equal(formResult.resultType, "input_required", JSON.stringify(formResult))
  const [reloadKey] = Object.keys(formResult.inputRequests)
  assert.match(formResult.inputRequests[reloadKey].params.message, /first printed sheet first/)
  const respond = (answer: object) =>
    rpc("tools/call", { name: reload, arguments: confirmation, inputResponses: { [reloadKey]: answer } })
  for (const answer of [
    { action: "decline" },
    { action: "cancel" },
    { action: "accept", content: { confirmed: false } }
  ])
    assert((await respond(answer)).isError)
  assert.equal(await claim(), null)
  const acceptedReload = { action: "accept", content: { confirmed: true } }
  assert.equal((await respond(acceptedReload)).structuredContent.state, "queued")
  assert.equal((await respond(acceptedReload)).content[0].text, "stale")
  const secondSide = await getPass(mcpJob.id, 1, 1)
  assert((await secondSide.report("completed")).ok)
  assert.equal((await call("get_print_progress", mcpJob)).structuredContent.state, "completed")
  const stop = (await call("print_files", request)).structuredContent
  assert((await (await getPass(stop.id, 0, 1)).report("completed")).ok)
  assert((await call("cancel_print", stop)).structuredContent.cancelled)
  assert.equal((await call(reload, { ...stop, ...confirmed })).content[0].text, "stale")
  assert.equal(await claim(), null)
  console.log(
    "PASS MCP managed duplex, first-pass review, form, decline, chat fallback, stale confirmation and cancellation"
  )
  const simulated = await post("v1/jobs", tokens.http, {
    printer,
    fileKeys,
    range: "1,3",
    margin: 5,
    layout: {
      rotation: 180,
      horizontal: "right",
      vertical: "bottom",
      width: 120,
      scale: 75,
      offsetX: -4.5,
      offsetY: -3.25
    },
    copies: 2,
    color: true,
    duplex: true
  })
  assert.equal(simulated.status, 201)
  const simulatedId = (await simulated.json()).id as string
  const merged = {
    requestId,
    printer,
    fileKeys: [report.key, photo.key],
    range: "2-3",
    orientation: "portrait",
    layout: { vertical: "top" },
    copies: 2
  }
  // Drop the response before reading the job ID, then recover through MCP alone.
  const lost = await rpcResponse("tools/call", { name: "print_files", arguments: merged })
  await lost.body?.cancel()
  const lookup = async () => (await call("list_print_jobs", { requestId })).structuredContent.jobs
  const found = await lookup()
  assert.equal(found.length, 1)
  const recovered = { id: found[0].id }
  assert.equal(found[0].requestId, requestId)
  assert.deepEqual((await call("list_print_jobs", { limit: 1 })).structuredContent.jobs, found)
  assert.deepEqual((await call("list_print_jobs", { printer: "Private" })).structuredContent.jobs, [])
  const progress = (await call("get_print_progress", recovered)).structuredContent
  assert.equal(progress.pages, 2)
  assert.equal(progress.copies, 2)
  assert.equal(progress.ahead, 1)
  assert.equal(progress.destination, printer)
  for (const changes of [
    { copies: 3 },
    { color: true },
    { layout: { vertical: "center" } },
    { range: "1" },
    { fileKeys: [photo.key, report.key] },
    { printer: "Private" }
  ]) {
    const conflict = await call("print_files", { ...merged, ...changes })
    assert.equal(conflict.isError, true)
    assert.equal(conflict.content[0].text, "submission_conflict")
  }
  const [{ api_key_id: mcpKey }] = await database`SELECT api_key_id FROM print_jobs WHERE id=${recovered.id}`
  await database`UPDATE api_keys SET printer_ids=ARRAY(SELECT id FROM printers WHERE name='Private') WHERE id=${mcpKey}`
  assert.deepEqual(await lookup(), [])
  assert.equal((await call("print_files", merged)).isError, true)
  await database`UPDATE api_keys SET printer_ids=ARRAY[${target}::uuid] WHERE id=${mcpKey}`
  await database`UPDATE api_uploads SET expires_at=now() WHERE id=${photo.key}`
  assert.deepEqual((await call("print_files", merged, true)).structuredContent, recovered)
  assert.deepEqual(await lookup(), found)
  console.log("PASS MCP response loss, concurrent retries, request conflicts, printer access and expired uploads")
  await database`UPDATE api_uploads SET expires_at=now() WHERE api_key_id=${keyId} AND id=${fileKeys[1]}`
  assert.equal((await post("v1/jobs", tokens.http, { printer, fileKeys })).status, 404)
  for (const fault of ["paper_jam", "offline", "paper_out"]) {
    const child = await startFault(fault)
    try {
      for (let attempt = 0; attempt < 50; attempt++) {
        const current = await (await rest(`printers/${encodeURIComponent(printer)}`)).json()
        if (current.fault === fault) break
        await Bun.sleep(100)
      }
      const offline = (await call("get_printer_status", { printer })).structuredContent
      assert.equal(offline.online, false)
      assert.equal(offline.fault, fault)
      assert.deepEqual((await (await rest("printers")).json()).printers, [])
      assert.deepEqual((await call("list_printers", {})).structuredContent.printers, [])
      assert.equal((await post("v1/jobs", tokens.http, { printer, fileKeys: [fileKeys[0]] })).status, 409)
      assert.equal((await call("print_files", { ...args, printer })).isError, true)
      assert.deepEqual((await call("print_files", merged)).structuredContent, recovered)
      assert.equal((await (await rest(`jobs/${simulatedId}`)).json()).state, "queued")
    } finally {
      if (child.exitCode === null) child.kill()
      await child.exited
    }
  }
  console.log("PASS goprint paper jam, offline, paper out, rejected submissions and queued job preservation")
  return [simulatedId, progress.id as string]
}
