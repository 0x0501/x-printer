export type DocumentPreviewProps = {
  file: File
  paper: 'A4' | 'Letter' | 'A3' | 'A5'
  orientation: 'portrait' | 'landscape'
  margin: number
  locale: 'zh' | 'en'
  onReady: (api: { pages: number; exportPdf: (pages: number[]) => Promise<Blob> } | null) => void
  onError: (message: 'bad_file' | 'doc_locked' | 'doc_invalid' | 'doc_export') => void
}

const sizes = {
  A3: [297, 420],
  A4: [210, 297],
  A5: [148, 210],
  Letter: [215.9, 279.4],
}

export type Sheet = { width: number; height: number; margin: number }
export const pixelsPerPoint = 96 / 72

export function paperSize(
  paper: DocumentPreviewProps['paper'],
  orientation: DocumentPreviewProps['orientation'],
  margin: number,
): Sheet | null {
  const [short, long] = sizes[paper]
  if (!Number.isFinite(margin) || margin < 0 || 2 * margin >= short) return null
  const points = 72 / 25.4
  const landscape = orientation === 'landscape'
  return {
    width: (landscape ? long : short) * points,
    height: (landscape ? short : long) * points,
    margin: margin * points,
  }
}

export function fit(sheet: Sheet, width: number, height: number) {
  const scale = Math.min(
    (sheet.width - 2 * sheet.margin) / width,
    (sheet.height - 2 * sheet.margin) / height,
  )
  return {
    width: width * scale,
    height: height * scale,
    x: (sheet.width - width * scale) / 2,
    y: (sheet.height - height * scale) / 2,
  }
}
