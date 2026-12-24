import type { ReactNode } from "react"
import type { Settings } from "@x-printer/shared"

export { fit, paperSize, type Sheet } from "@x-printer/shared/paper"
export const pixelsPerPoint = 96 / 72
export class MissingGlyphError extends Error {}

export type DocumentPreviewProps = {
  file: File
  paper: Settings["paper"]
  orientation: Settings["orientation"]
  margin: Settings["margin"]
  layout?: Settings["layout"]
  action: ReactNode
  onReady: (api: { pages: number; exportPdf: (pages: number[]) => Promise<Blob> } | null) => void
  onError: (
    message:
      | ""
      | "bad_file"
      | "doc_locked"
      | "doc_invalid"
      | "doc_timeout"
      | "doc_export"
      | "doc_font_failed"
      | "doc_font_missing"
  ) => void
}
