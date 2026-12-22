import type { ReactNode } from "react"
import { maxMargin, pageMargins, type Margins, type Settings } from "@x-printer/shared"

export class MissingGlyphError extends Error {}

export type DocumentPreviewProps = {
  file: File
  paper: "A4" | "Letter" | "A3" | "A5"
  orientation: "portrait" | "landscape"
  margin: Settings["margin"]
  locale: "zh" | "en"
  action: ReactNode
  onReady: (api: { pages: number; exportPdf: (pages: number[]) => Promise<Blob> } | null) => void
  onError: (
    message: "bad_file" | "doc_locked" | "doc_invalid" | "doc_export" | "doc_font_failed" | "doc_font_missing"
  ) => void
}

const sizes = {
  A3: [297, 420],
  A4: [210, 297],
  A5: [148, 210],
  Letter: [215.9, 279.4]
}

export type Sheet = { width: number; height: number; margins: Margins }
export const pixelsPerPoint = 96 / 72

export function paperSize(
  paper: DocumentPreviewProps["paper"],
  orientation: DocumentPreviewProps["orientation"],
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
