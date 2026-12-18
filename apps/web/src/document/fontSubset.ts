import { init, subset } from 'hb-subset-wasm'
import wasm from 'hb-subset-wasm/hb-subset.wasm?url'
import type { jsPDF } from 'jspdf'
import { parseFont, type DocumentFonts, type Face } from './fonts'
import { MissingGlyphError } from './paper'

let ready: Promise<void> | undefined

async function loadSubsetter() {
  const response = await fetch(wasm)
  if (!response.ok) throw new Error('Cannot load the font subsetter')
  await init(await response.arrayBuffer())
}

function coverage(cmap: DataView) {
  for (let index = 0; index < cmap.getUint16(2); index++) {
    const record = 4 + 8 * index
    const platform = cmap.getUint16(record)
    const offset = cmap.getUint32(record + 4)
    if ((platform !== 0 && platform !== 3) || cmap.getUint16(offset) !== 4) continue
    const count = cmap.getUint16(offset + 6) / 2
    const ends = offset + 14
    const starts = ends + count * 2 + 2
    const deltas = starts + count * 2
    const ranges = deltas + count * 2
    return (code: number) => {
      let low = 0
      let high = count
      while (low < high) {
        const middle = (low + high) >>> 1
        if (cmap.getUint16(ends + middle * 2) < code) low = middle + 1
        else high = middle
      }
      const position = low * 2
      if (low === count || code < cmap.getUint16(starts + position)) return false
      const address = ranges + position
      const range = cmap.getUint16(address)
      const glyph = range ? cmap.getUint16(address + range + 2 * (code - cmap.getUint16(starts + position))) : code
      return !!glyph && ((glyph + cmap.getInt16(deltas + position)) & 0xffff) !== 0
    }
  }
  throw new Error('Missing Unicode BMP character map')
}

type Embedded = { id: string; text: Set<string> }
type Span = { text: string; id: string }

function subsetName(face: Face, index: number) {
  const prefix = Array.from({ length: 6 }, (_, place) => String.fromCharCode(65 + Math.floor(index / 26 ** place) % 26)).join('')
  const name = face.family.replace(/[^a-zA-Z0-9-]/g, '') || 'Font'
  return `${prefix}+${name}${face.weight >= 600 ? 'Bold' : ''}${face.italic ? 'Italic' : ''}`
}

export function pdfFonts(fonts: DocumentFonts) {
  const used = new Map<Face, Embedded>()
  const maps = new Map<Face, (code: number) => boolean>()
  async function spans(font: string, text: string) {
    const [style, family] = font.split('px ')
    const bold = /\bbold\b/.test(style)
    const italic = /\bitalic\b/.test(style)
    const preferred = fonts.match(family, bold, italic)
    const latin = fonts.match(fonts.latin, bold, italic)!
    const cjk = fonts.match(fonts.cjk, bold, italic)!
    const result: Span[] = []
    for (const character of text) {
      const code = character.codePointAt(0)!
      if (code < 32 || /[\u200b\u200e\u200f\ufeff]/u.test(character)) continue
      if (code > 0xffff) throw new MissingGlyphError(character)
      const candidates = code >= 0x2e80 ? [preferred, cjk, latin] : [preferred, latin, cjk]
      let matched = false
      for (const face of candidates) {
        if (!face) continue
        if (!maps.has(face)) {
          const buffer = await fonts.bytes(face)
          maps.set(face, coverage(parseFont(buffer).table('cmap')))
        }
        if (!maps.get(face)!(code)) continue
        let entry = used.get(face)
        if (!entry) {
          entry = { id: subsetName(face, used.size), text: new Set() }
          used.set(face, entry)
        }
        entry.text.add(character)
        const last = result.at(-1)
        if (last?.id === entry.id) last.text += character
        else result.push({ text: character, id: entry.id })
        matched = true
        break
      }
      if (!matched) throw new MissingGlyphError(character)
    }
    return result
  }

  async function embed(pdf: jsPDF) {
    if (!used.size) return
    ready ??= loadSubsetter().catch(error => { ready = undefined; throw error })
    await ready
    for (const [face, entry] of used) {
      const buffer = await fonts.bytes(face)
      const bytes = await subset(new Uint8Array(buffer), {
        text: [...entry.text].join(''), noHinting: true, dropTables: ['GSUB', 'GPOS', 'GDEF', 'kern'],
      })
      fonts.signal.throwIfAborted()
      const file = `${entry.id}.ttf`
      let binary = ''
      for (let offset = 0; offset < bytes.length; offset += 8192) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192))
      }
      pdf.addFileToVFS(file, btoa(binary))
      pdf.addFont(file, entry.id, 'normal', undefined, 'Identity-H')
    }
  }
  return { spans, embed }
}
