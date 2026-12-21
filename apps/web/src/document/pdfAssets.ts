const assets = import.meta.glob<string>(
  [
    "../../node_modules/pdfjs-dist/cmaps/*.bcmap",
    "../../node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}",
    "../../node_modules/pdfjs-dist/wasm/*.wasm"
  ],
  { query: "?url", import: "default", eager: true }
)

const directories = { cMapUrl: "cmaps", standardFontDataUrl: "standard_fonts", wasmUrl: "wasm" }

export class BinaryDataFactory {
  async fetch({ kind, filename }: { kind: keyof typeof directories; filename: string }) {
    const url = assets[`../../node_modules/pdfjs-dist/${directories[kind]}/${filename}`]
    if (!url) throw new Error(`Unknown PDF resource ${filename}`)
    const response = await fetch(url)
    if (!response.ok) throw new Error(`Missing PDF resource ${filename}`)
    return new Uint8Array(await response.arrayBuffer())
  }
}
