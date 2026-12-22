import { maxMargin, pageMargins, type Margins, type Settings } from "./domain"

const sizes = {
  A3: [297, 420],
  A4: [210, 297],
  A5: [148, 210],
  Letter: [215.9, 279.4]
}

export type Sheet = { width: number; height: number; margins: Margins }

export function paperSize(
  paper: Settings["paper"],
  orientation: Settings["orientation"],
  margin: Settings["margin"]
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
  const points = 72 / 25.4
  return {
    width: width * points,
    height: height * points,
    margins: { top: top * points, right: right * points, bottom: bottom * points, left: left * points }
  }
}

export function fit(sheet: Sheet, width: number, height: number) {
  const { top, right, bottom, left } = sheet.margins
  const availableWidth = sheet.width - left - right
  const availableHeight = sheet.height - top - bottom
  const scale = Math.min(availableWidth / width, availableHeight / height)
  return {
    width: width * scale,
    height: height * scale,
    x: left + (availableWidth - width * scale) / 2,
    y: bottom + (availableHeight - height * scale) / 2
  }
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
