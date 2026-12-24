import { expect, test } from "bun:test"
import { printLayout } from "@x-printer/shared"
import { fit, fitPage, LayoutOverflowError, paperSize } from "@x-printer/shared/paper"

const points = 72 / 25.4

test("a wide invoice fills portrait A4 and stays centered unless top alignment is requested", () => {
  const sheet = paperSize("A4", "portrait", 0)!
  const centered = fit(sheet, 600, 400)
  expect(centered.x).toBeCloseTo(0)
  expect(centered.y / points).toBeCloseTo(78.5)
  const invoice = fit(paperSize("A4", "portrait", 0, { vertical: "top" })!, 600, 400)
  expect(invoice.width / points).toBeCloseTo(210)
  expect(invoice.height / points).toBeCloseTo(140)
  expect(invoice.x).toBeCloseTo(0)
  expect(invoice.y / points).toBeCloseTo(157)
  expect(invoice.y + invoice.height).toBeCloseTo(sheet.height)
})

test("all nine anchors use the remaining space after asymmetric margins and proportional scaling", () => {
  const margin = { top: 10, right: 15, bottom: 7, left: 5 }
  for (const horizontal of ["left", "center", "right"] as const) {
    for (const vertical of ["top", "center", "bottom"] as const) {
      const layout = { horizontal, vertical, width: 120, height: 60, scale: 75 }
      const box = fit(paperSize("A4", "portrait", margin, layout)!, 600, 400)
      expect(box.width / points).toBeCloseTo(67.5)
      expect(box.height / points).toBeCloseTo(45)
      expect(box.x / points).toBeCloseTo({ left: 5, center: 66.25, right: 127.5 }[horizontal])
      expect(box.y / points).toBeCloseTo({ top: 242, center: 124.5, bottom: 7 }[vertical])
    }
  }
})

test("fractional millimetres follow the sheet axes after rotation and cannot clip content", () => {
  const layout = { horizontal: "right", vertical: "top", width: 90, offsetX: -2.5, offsetY: 3.25 } as const
  const sheet = paperSize("A4", "landscape", 5, layout)!
  const content = { width: 200, height: 300 }
  for (const angle of [0, 90, 180, 270]) {
    const box = fitPage(sheet, content, angle)
    const sideways = angle % 180 !== 0
    const height = sideways ? 60 : 135
    expect(box.width / points).toBeCloseTo(sideways ? height : 90)
    expect(box.height / points).toBeCloseTo(sideways ? 90 : height)
    expect(box.x / points).toBeCloseTo(angle >= 180 ? 289.5 : 199.5)
    expect(box.y / points).toBeCloseTo(angle === 90 || angle === 180 ? 201.75 : 201.75 - height)
  }
  for (const shift of [{ offsetX: 0.1 }, { offsetY: -0.1 }, { offsetX: -198 }, { offsetY: 66 }]) {
    expect(() => fit({ ...sheet, layout: { ...layout, ...shift } }, 200, 300)).toThrow(LayoutOverflowError)
  }
})

test("invalid layout values and unrecognized options fail validation", () => {
  for (const layout of [
    { horizontal: "top" },
    { vertical: "left" },
    { rotation: 45 },
    { scale: 0 },
    { scale: 101 },
    { width: -5 },
    { height: 0 },
    { offsetX: "1" },
    { offsetY: Infinity },
    { alignment: "top" }
  ]) {
    expect(printLayout.safeParse(layout).success).toBe(false)
  }
})
