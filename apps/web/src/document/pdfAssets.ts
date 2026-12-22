const assets = import.meta.glob<string>(["./cmaps/*.bcmap", "./standard_fonts/*.{pfb,ttf}", "./wasm/*.wasm"], {
  base: "/node_modules/pdfjs-dist",
  query: "?url",
  import: "default",
  eager: true
})

const directories = { cMapUrl: "cmaps", standardFontDataUrl: "standard_fonts", wasmUrl: "wasm" }

export class BinaryDataFactory {
  async fetch({ kind, filename }: { kind: keyof typeof directories; filename: string }) {
    const url = assets[`./${directories[kind]}/${filename}`]
    if (!url) throw new Error(`Unknown PDF resource ${filename}`)
    const response = await fetch(url)
    if (!response.ok) throw new Error(`Missing PDF resource ${filename}`)
    return new Uint8Array(await response.arrayBuffer())
  }
}
