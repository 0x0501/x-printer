export type FontInfo = {
  family: string
  label: string
  weight: number
  italic: boolean
  url: string
}

export function fontTables(header: DataView, size: number) {
  if (header.getUint32(0) !== 0x10000) throw new Error("Expected a standalone TrueType font")
  const tables = new Map<string, { offset: number; length: number }>()
  const count = header.getUint16(4)
  for (let index = 0; index < count; index++) {
    const start = 12 + 16 * index
    const name = String.fromCharCode(...new Uint8Array(header.buffer, header.byteOffset + start, 4))
    const offset = header.getUint32(start + 8)
    const length = header.getUint32(start + 12)
    if (offset + length > size) throw new Error("Invalid font table")
    tables.set(name, { offset, length })
  }
  for (const name of ["glyf", "loca", "OS/2", "name", "cmap", "maxp"]) {
    if (!tables.has(name)) throw new Error(`Missing font table ${name}`)
  }
  return tables
}

export function checkEmbedding(metrics: DataView) {
  const permissions = metrics.getUint16(8)
  if (permissions & 0x0302) throw new Error("Font does not allow outline embedding and subsetting")
}

export function readFamily(names: DataView) {
  const decoder = new TextDecoder("utf-16be")
  const count = names.getUint16(2)
  const storage = names.getUint16(4)
  const families = new Map<number, string>()
  for (let index = 0; index < count; index++) {
    const record = 6 + index * 12
    const platform = names.getUint16(record)
    if ((platform !== 3 && platform !== 0) || names.getUint16(record + 6) !== 1) continue
    const language = names.getUint16(record + 4)
    const length = names.getUint16(record + 8)
    const offset = storage + names.getUint16(record + 10)
    if (length > 256 || offset + length > names.byteLength) continue
    const name = decoder.decode(new Uint8Array(names.buffer, names.byteOffset + offset, length)).trim()
    if (name && !/[\u0000-\u001f"'\\,;]/.test(name)) families.set(language, name)
  }
  const family = families.get(0x0409) ?? families.values().next().value
  if (!family) throw new Error("Missing font family")
  return { family, label: families.get(0x0804) ?? families.get(0x0404) ?? family }
}
