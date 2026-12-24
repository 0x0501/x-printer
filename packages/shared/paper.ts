import { maxMargin, pageMargins, type Margins, type PrintLayout, type Settings } from "./domain"

const sizes = {
  A3: [297, 420],
  A4: [210, 297],
  A5: [148, 210],
  Letter: [215.9, 279.4]
}

const points = 72 / 25.4
export type Sheet = { width: number; height: number; margins: Margins; layout?: PrintLayout }
export class LayoutOverflowError extends Error {}

export function paperSize(
  paper: Settings["paper"],
  orientation: Settings["orientation"],
  margin: Settings["margin"],
  layout?: PrintLayout
): Sheet | null {
  const [short, long] = sizes[paper]
  const landscape = orientation === "landscape"
  const width = landscape ? long : short
  const height = landscape ? short : long
  const { top, right, bottom, left } = pageMargins(margin)
  if (
    [top, right, bottom, left].some(value => !Number.isInteger(value) || value < 0 || value > maxMargin) ||
    left + right >= width ||
    top + bottom >= height
  )
    return null
  return {
    width: width * points,
    height: height * points,
    layout,
    margins: { top: top * points, right: right * points, bottom: bottom * points, left: left * points }
  }
}

export function fit(sheet: Sheet, width: number, height: number) {
  const { top, right, bottom, left } = sheet.margins
  const { layout = {} } = sheet
  const availableWidth = sheet.width - left - right
  const availableHeight = sheet.height - top - bottom
  const limitWidth = layout.width === undefined ? availableWidth : Math.min(availableWidth, layout.width * points)
  const limitHeight = layout.height === undefined ? availableHeight : Math.min(availableHeight, layout.height * points)
  const scale = Math.min(limitWidth / width, limitHeight / height) * ((layout.scale ?? 100) / 100)
  const spareWidth = availableWidth - width * scale
  const spareHeight = availableHeight - height * scale
  const horizontal = { left: 0, center: 0.5, right: 1 }[layout.horizontal ?? "center"]
  const vertical = { bottom: 0, center: 0.5, top: 1 }[layout.vertical ?? "center"]
  const fromLeft = spareWidth * horizontal + (layout.offsetX ?? 0) * points
  const fromBottom = spareHeight * vertical - (layout.offsetY ?? 0) * points
  const tolerance = 1e-6
  if (
    fromLeft < -tolerance ||
    fromLeft > spareWidth + tolerance ||
    fromBottom < -tolerance ||
    fromBottom > spareHeight + tolerance
  )
    throw new LayoutOverflowError()
  return { width: width * scale, height: height * scale, x: left + fromLeft, y: bottom + fromBottom }
}

export function fitPage(sheet: Sheet, content: { width: number; height: number }, angle: number) {
  const sideways = angle % 180 !== 0
  const box = sideways ? fit(sheet, content.height, content.width) : fit(sheet, content.width, content.height)
  return {
    x: box.x + (angle === 180 || angle === 270 ? box.width : 0),
    y: box.y + (angle === 90 || angle === 180 ? box.height : 0),
    width: sideways ? box.height : box.width,
    height: sideways ? box.width : box.height
  }
}
