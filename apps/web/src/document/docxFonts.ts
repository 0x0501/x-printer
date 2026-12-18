import type { IEditorData, IElement } from '@hufe921/canvas-editor'
import JSZip from 'jszip'

type FontPair = { latin: string; eastAsian: string }
const eastAsian = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\ufe30-\ufe4f\uff01-\uffef]/u
const runs = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\ufe30-\ufe4f\uff01-\uffef]+|[^\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\ufe30-\ufe4f\uff01-\uffef]+/gu

function themeFamilies(theme?: string, language?: string) {
  const families = new Map<string, string>()
  if (!theme) return families
  const xml = new DOMParser().parseFromString(theme, 'application/xml')
  const script = /^ja/i.test(language ?? '') ? 'Jpan' : /^ko/i.test(language ?? '') ? 'Hang'
    : /^zh-(TW|HK|MO|Hant)/i.test(language ?? '') ? 'Hant' : 'Hans'
  for (const kind of ['minor', 'major']) {
    const group = xml.getElementsByTagNameNS('*', `${kind}Font`)[0]
    if (!group) continue
    const latin = group.getElementsByTagNameNS('*', 'latin')[0]?.getAttribute('typeface')
    const asian = group.getElementsByTagNameNS('*', 'ea')[0]?.getAttribute('typeface') ||
      [...group.getElementsByTagNameNS('*', 'font')].find(font => font.getAttribute('script') === script)?.getAttribute('typeface')
    if (latin) {
      families.set(`${kind}Ascii`, latin)
      families.set(`${kind}HAnsi`, latin)
    }
    if (asian) families.set(`${kind}EastAsia`, asian)
  }
  return families
}

function splitFamilies(data: IEditorData, defaultFont: string, pairs: Map<string, FontPair>) {
  function split(elements: IElement[]): IElement[] {
    return elements.flatMap(element => {
      if (element.valueList) element.valueList = split(element.valueList)
      for (const row of element.trList ?? []) for (const cell of row.tdList) cell.value = split(cell.value)
      const pair = pairs.get(element.font || defaultFont)
      if (!pair) return [element]
      if (element.type && element.type !== 'text') {
        return [{ ...element, font: eastAsian.test(element.value) ? pair.eastAsian : pair.latin }]
      }
      return (element.value.match(runs) ?? ['']).map(value => ({
        ...element, value, font: eastAsian.test(value) ? pair.eastAsian : pair.latin,
      }))
    })
  }
  if (data.header) data.header = split(data.header)
  data.main = split(data.main)
  if (data.footer) data.footer = split(data.footer)
  return pairs.get(defaultFont)?.latin ?? defaultFont
}

export async function docxFonts(input: ArrayBuffer, signal: AbortSignal) {
  const archive = await JSZip.loadAsync(input)
  const [theme, settings] = await Promise.all([
    archive.file('word/theme/theme1.xml')?.async('text'),
    archive.file('word/settings.xml')?.async('text'),
  ])
  const language = settings && new DOMParser().parseFromString(settings, 'application/xml')
    .getElementsByTagName('w:themeFontLang')[0]?.getAttribute('w:eastAsia')
  const families = themeFamilies(theme, language || undefined)
  const pairs = new Map<string, FontPair>()
  const aliases = new Map<string, string>()
  let changed = false
  for (const file of archive.file(/^word\/(document|styles|header\d*|footer\d*)\.xml$/)) {
    signal.throwIfAborted()
    const text = await file.async('text')
    if (!text.includes('w:rFonts')) continue
    const xml = new DOMParser().parseFromString(text, 'application/xml')
    let modified = false
    for (const fonts of xml.getElementsByTagName('w:rFonts')) {
      const resolve = (name: string) => families.get(fonts.getAttribute(`w:${name}Theme`) ?? '') || fonts.getAttribute(`w:${name}`)
      const latin = resolve('ascii') || resolve('hAnsi')
      const asian = resolve('eastAsia')
      let name = asian || latin
      if (latin && asian && latin !== asian) {
        const key = `${latin}\0${asian}`
        name = aliases.get(key) ?? `XPrinterDocxPair${pairs.size}`
        aliases.set(key, name)
        pairs.set(name, { latin, eastAsian: asian })
      }
      if (!name || name === (fonts.getAttribute('w:eastAsia') || fonts.getAttribute('w:ascii') || fonts.getAttribute('w:hAnsi'))) continue
      fonts.setAttribute('w:eastAsia', name)
      modified = true
    }
    if (!modified) continue
    archive.file(file.name, new XMLSerializer().serializeToString(xml), { compression: 'STORE' })
    changed = true
  }
  return {
    arrayBuffer: changed ? await archive.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' }) : input,
    split: pairs.size ? (data: IEditorData, defaultFont: string) => splitFamilies(data, defaultFont, pairs) : undefined,
  }
}
