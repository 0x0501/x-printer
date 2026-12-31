import assert from "node:assert/strict"
import { expect, test } from "bun:test"
import { pageNumbers, settingsSchema } from "@x-printer/shared"
import { PDFDocument } from "pdf-lib"

Object.assign(process.env, {
  DATABASE_PASSWORD: "",
  DATABASE_URL: "postgres://localhost:1/unused",
  S3_SECRET_ACCESS_KEY: "unused"
})
const { planSheets, passPdfs } = await import("@/api/duplex")
const { decisionResult, transition, reloadInput, eventSchema, resolve } = await import("@/api/queue")
const { selectPages } = await import("@/api/print-files")

const settings = {
  kind: "pdf",
  paper: "A4",
  orientation: "portrait",
  color: false,
  copies: 1,
  duplex: false,
  manualDuplex: true,
  margin: 0
} as const

test("parity uses original page numbers across files, even after a sparse range", () => {
  expect(selectPages([3, 4], "7, 2-5，3", 2, "odd")).toEqual([[2], [1, 3]])
  expect(selectPages([3, 4], "7, 2-5，3", 2, "even")).toEqual([[1], [0]])
  expect(selectPages([3, 4], "even", 2)).toEqual([[1], [0, 2]])
  expect(selectPages([3, 4], "odd", 2)).toEqual([
    [0, 2],
    [1, 3]
  ])
  expect(selectPages([100, 100], "all", 5, "odd").flat().length).toBe(100)
  expect(() => selectPages([1], "even", 1)).toThrow("range")
  expect(() => selectPages([3], "odd", 1, "even")).toThrow("range")
  expect(() => selectPages([3], "1-4", 1, "even")).toThrow("range")
  expect(() => selectPages([100, 100], "all", 6, "odd")).toThrow("pages")
  for (let total = 1; total <= 200; total++) {
    const odd = pageNumbers("", total, "odd")
    const even = pageNumbers("", total, "even")
    assert.deepEqual(
      odd.flatMap((n, i) => (i < even.length ? [n, even[i]] : [n])),
      pageNumbers("", total)
    )
  }
})

test("every supported two-pass plan reconstructs the selected document per copy", () => {
  for (let pages = 2; pages <= 200; pages++) {
    for (let copies = 1; copies <= 99 && copies * pages <= 500; copies++) {
      const length = Math.ceil(pages / 2) * copies
      for (const order of ["same", "reverse"] as const) {
        if (length > 200) {
          assert.throws(() => planSheets(pages, copies, order), /sheets/)
          continue
        }
        const { fronts, backs } = planSheets(pages, copies, order)
        assert.equal(fronts.length, length)
        assert.equal(backs.length, length)
        for (let i = 0; i < length; i++) {
          const offset = (i % Math.ceil(pages / 2)) * 2
          const feed = order === "reverse" ? length - 1 - i : i
          assert.equal(fronts[i], offset)
          assert.equal(backs[feed], offset + 1 === pages ? null : offset + 1)
        }
      }
    }
  }
  expect(planSheets(5, 1, undefined)).toEqual({ fronts: [0, 2, 4], backs: [null, 3, 1] })
})

test("pass PDF content preserves identity, copy boundaries, blank size and both feed orders", async () => {
  const source = await PDFDocument.create()
  for (let i = 1; i <= 5; i++) source.addPage([100 + i, 200]).drawText(String(i))
  const bytes = await source.save()
  for (const reloadOrder of ["reverse", "same"] as const) {
    const { front, back } = await passPdfs(bytes, 5, { ...settings, copies: 2, reloadOrder })
    const shape = async (data: Uint8Array) =>
      (await PDFDocument.load(data)).getPages().map(p => (p.node.Contents() ? p.getWidth() : -p.getWidth()))
    expect(await shape(front)).toEqual([101, 103, 105, 101, 103, 105])
    const expected = [102, 104, -105, 102, 104, -105]
    expect(await shape(back)).toEqual(reloadOrder === "same" ? expected : expected.reverse())
  }
})

test("a front receipt, late receipt or review cannot finish both passes", () => {
  const front = { frontKey: "front.pdf", backSide: false, reprint: 0 }
  const back = { ...front, backSide: true, reprint: 1 }
  for (const state of ["printing", "review"] as const) {
    expect(transition(state, "completed", 0, front)).toBe("awaiting_reload")
    expect(transition(state, "completed", 0, back)).toBe("completed")
    expect(transition(state, "completed", 0, { frontKey: null, backSide: false })).toBe("completed")
  }
  for (const event of [...eventSchema.shape.state.options, "timeout"] as const)
    expect(transition("awaiting_reload", event, 0, front)).toBeNull()
  expect(decisionResult({ ...front, state: "review" }, "completed").state).toBe("awaiting_reload")
  expect(decisionResult({ ...front, state: "review" }, "queued")).toEqual({
    state: "queued",
    backSide: false,
    reprint: 1
  })
  expect(decisionResult({ ...front, state: "awaiting_reload" }, "queued")).toEqual({
    state: "queued",
    backSide: true,
    reprint: 1
  })
  expect(decisionResult({ ...back, state: "review" }, "queued")).toEqual({
    state: "queued",
    backSide: true,
    reprint: 2
  })
  expect(decisionResult({ ...back, state: "review" }, "completed").state).toBe("completed")
  expect(() => resolve("0123456789ABCDEF", 1, "completed", "awaiting_reload")).toThrow("invalid")
})

test("managed duplex rejects ambiguous modes and implicit reloads", () => {
  expect(settingsSchema.safeParse(settings).success).toBe(true)
  expect(settingsSchema.safeParse({ ...settings, kind: "docx", duplex: true }).success).toBe(false)
  expect(settingsSchema.safeParse({ ...settings, manualDuplex: false, reloadOrder: "same" }).success).toBe(false)
  for (const input of [
    { attempt: 1 },
    { attempt: 1, confirmed: false },
    { attempt: 0, confirmed: true },
    { attempt: 1, confirmed: "true" }
  ])
    expect(reloadInput.safeParse(input).success).toBe(false)
})
