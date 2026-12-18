import type { IEditorData, IElement } from '@hufe921/canvas-editor'
import { checkEmbedding, fontTables, readFamily, type FontInfo } from '../../server/trueType'
import regular from 'pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf?url'
import bold from 'pdfjs-dist/standard_fonts/LiberationSans-Bold.ttf?url'
import italic from 'pdfjs-dist/standard_fonts/LiberationSans-Italic.ttf?url'
import boldItalic from 'pdfjs-dist/standard_fonts/LiberationSans-BoldItalic.ttf?url'
import chinese from '@expo-google-fonts/noto-sans-sc/400Regular/NotoSansSC_400Regular.ttf?url'
import chineseBold from '@expo-google-fonts/noto-sans-sc/700Bold/NotoSansSC_700Bold.ttf?url'

type LocalFont = { family: string; style: string; blob(): Promise<Blob> }
type FontWindow = Window & { queryLocalFonts?: () => Promise<LocalFont[]> }
export type Face = Omit<FontInfo, 'url'> & { read: () => Promise<ArrayBuffer> }
const latinRange = 'U+0000-2E7F'
const asianRange = 'U+2E80-FFFF'
const defaults = [
  'Microsoft YaHei', 'SimSun', 'SimHei', 'KaiTi', 'FangSong', 'PingFang SC', 'Arial',
  'Calibri', 'Cambria', 'Georgia', 'Times New Roman', 'Verdana', 'Segoe UI', 'Ink Free', 'Fantasy',
  '华文宋体', '华文黑体', '华文仿宋', '华文楷体', '华文琥珀', '华文隶书', '华文新魏', '华文行楷', '华文中宋', '华文彩云',
]
const key = (name: string) => name.trim().replace(/^['"]|['"]$/g, '').toLowerCase()

export function parseFont(buffer: ArrayBuffer) {
  const tables = fontTables(new DataView(buffer), buffer.byteLength)
  function table(name: string) {
    const { offset, length } = tables.get(name)!
    return new DataView(buffer, offset, length)
  }
  const metrics = table('OS/2')
  checkEmbedding(metrics)
  return { table, weight: metrics.getUint16(4), italic: Boolean(metrics.getUint16(62) & 1) }
}

export class DocumentFonts {
  private families = new Map<string, Face[]>()
  private buffers = new Map<Face, Promise<ArrayBuffer>>()
  private unavailable = new Set<Face>()
  private previews = new Map<Face, Map<string, Promise<FontFace>>>()
  private names = new Map(defaults.map(name => [key(name), { family: name, label: name }]))
  readonly canAccessLocal = !!(window as FontWindow).queryLocalFonts
  localEnabled = false
  readonly latin: Face[]
  readonly cjk: Face[]

  constructor(readonly signal: AbortSignal) {
    this.latin = [regular, bold, italic, boldItalic].map((url, index) =>
      this.remote({ family: 'Liberation Sans', label: 'Liberation Sans', weight: index % 2 ? 700 : 400, italic: index > 1, url }))
    this.cjk = [chinese, chineseBold].map((url, index) =>
      this.remote({ family: 'Noto Sans SC', label: 'Noto Sans SC', weight: index ? 700 : 400, italic: false, url }))
    signal.addEventListener('abort', () => {
      for (const aliases of this.previews.values()) {
        for (const preview of aliases.values()) void preview.then(face => document.fonts.delete(face), () => {})
      }
      this.buffers.clear()
      this.previews.clear()
    }, { once: true })
  }

  private register(face: Face, prefer = true) {
    const id = key(face.family)
    const variants = this.families.get(id) ?? []
    if (prefer) variants.unshift(face)
    else variants.push(face)
    this.families.set(id, variants)
    this.families.set(key(face.label), variants)
    if (key(face.label) !== id) this.names.delete(key(face.label))
    const label = face.label === face.family ? this.names.get(id)?.label ?? face.label : face.label
    this.names.set(id, { family: face.family, label })
    return face
  }

  private remote({ url, ...info }: FontInfo) {
    return this.register({ ...info, read: async () => {
      const response = await fetch(url, { signal: this.signal })
      if (!response.ok) throw new Error('Font download failed')
      return response.arrayBuffer()
    } })
  }

  async discover() {
    const response = await fetch('/api/fonts', { signal: this.signal })
    if (!response.ok) throw new Error('Font catalogue unavailable')
    const entries = await response.json() as FontInfo[]
    this.signal.throwIfAborted()
    for (const info of entries) this.remote(info)
  }

  async enableLocal() {
    const local = await (window as FontWindow).queryLocalFonts!()
    this.signal.throwIfAborted()
    if (!local.length) throw new Error('Local font access unavailable')
    for (const font of local) {
      const family = font.family
      const weight = /bold|heavy|black/i.test(font.style) ? 700 : /light/i.test(font.style) ? 300 : 400
      this.register({ family, label: family, weight, italic: /italic|oblique/i.test(font.style),
        read: async () => (await font.blob()).arrayBuffer() }, false)
    }
    this.localEnabled = true
  }

  async addFile(file: File) {
    const buffer = await file.arrayBuffer()
    this.signal.throwIfAborted()
    const { table, weight, italic } = parseFont(buffer)
    const names = readFamily(table('name'))
    this.register({ ...names, weight, italic, read: async () => buffer })
    return names.family
  }

  list(current: string) {
    const selected = this.families.get(key(current))?.[0]?.family ?? current
    const names = new Map(this.names)
    if (!names.has(key(selected))) names.set(key(selected), { family: selected, label: selected })
    return [...names.values()].sort((first, second) => first.family.localeCompare(second.family))
  }

  match(name: string | Face[], isBold = false, isItalic = false) {
    const variants = typeof name === 'string' ? this.families.get(key(name)) : name
    const score = (face: Face) => Math.abs(face.weight - (isBold ? 700 : 400)) + (isItalic === face.italic ? 0 : 1000)
    let best: Face | undefined
    for (const face of variants ?? []) {
      if (!this.unavailable.has(face) && (!best || score(face) < score(best))) best = face
    }
    return best
  }

  async bytes(face: Face) {
    this.signal.throwIfAborted()
    let pending = this.buffers.get(face)
    if (!pending) {
      pending = face.read().then(buffer => {
        this.signal.throwIfAborted()
        parseFont(buffer)
        return buffer
      }).catch(error => {
        this.buffers.delete(face)
        throw error
      })
      this.buffers.set(face, pending)
    }
    return pending
  }

  private async load(face: Face, name: string, unicodeRange?: string) {
    const buffer = await this.bytes(face)
    const id = `${key(name)}:${unicodeRange ?? ''}`
    const aliases = this.previews.get(face) ?? new Map<string, Promise<FontFace>>()
    this.previews.set(face, aliases)
    if (!aliases.has(id)) {
      const preview = new FontFace(JSON.stringify(key(name)), buffer, {
        weight: String(face.weight), style: face.italic ? 'italic' : 'normal', unicodeRange,
      }).load().then(loaded => {
        this.signal.throwIfAborted()
        document.fonts.add(loaded)
        return loaded
      }).catch(error => {
        aliases.delete(id)
        throw error
      })
      aliases.set(id, preview)
    }
    await aliases.get(id)
  }

  needsPreview(name: string, isBold = false, isItalic = false) {
    const face = this.match(name, isBold, isItalic)
    return !!face && !this.previews.get(face)?.has(`${key(name)}:`)
  }

  async preview(name: string, isBold = false, isItalic = false, text = '') {
    const face = this.match(name, isBold, isItalic)
    if (face) {
      try {
        await this.load(face, name)
        return
      } catch (error) {
        this.signal.throwIfAborted()
        if (!this.latin.includes(face) && !this.cjk.includes(face)) this.unavailable.add(face)
        throw error
      }
    }
    const tasks = []
    if (/[\u0020-\u2e7f]/u.test(text)) tasks.push(this.load(this.match(this.latin, isBold, isItalic)!, name, latinRange))
    if (/[\u2e80-\uffff]/u.test(text)) tasks.push(this.load(this.match(this.cjk, isBold, isItalic)!, name, asianRange))
    const results = await Promise.allSettled(tasks)
    if (results.some(result => result.status === 'rejected')) throw new Error('Font fallback failed')
  }

  async prepare(data: IEditorData, defaultFont: string) {
    const used = new Map<string, { name: string; bold?: boolean; italic?: boolean; text: string }>()
    const visit = (elements: IElement[] = []) => {
      for (const element of elements) {
        if (element.type !== 'image' && element.value.trim()) {
          const { bold, italic } = element
          const name = element.font || defaultFont
          const id = `${key(name)}:${!!bold}:${!!italic}`
          const entry = used.get(id) ?? { name, bold, italic, text: '' }
          entry.text += element.value
          used.set(id, entry)
        }
        if (element.valueList) visit(element.valueList)
        for (const row of element.trList ?? []) for (const cell of row.tdList) visit(cell.value)
      }
    }
    visit(data.header)
    visit(data.main)
    visit(data.footer)
    const tasks = [...used.values()].map(item => this.preview(item.name, item.bold, item.italic, item.text))
    const results = await Promise.allSettled(tasks)
    this.signal.throwIfAborted()
    if (results.some(result => result.status === 'rejected')) throw new Error('doc_font_failed')
    return this.previews.size
  }
}
