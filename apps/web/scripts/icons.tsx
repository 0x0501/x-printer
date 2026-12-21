import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { Resvg } from "@resvg/resvg-js"
import {
  Check,
  CircleAlert,
  Copy,
  Download,
  Eye,
  EyeOff,
  History,
  Languages,
  ListChecks,
  Minus,
  Moon,
  PanelBottomClose,
  Pause,
  Play,
  Printer,
  Settings2,
  Square,
  Sun,
  SunMoon,
  X
} from "lucide-react"
import { renderToStaticMarkup } from "react-dom/server"

const root = resolve(import.meta.dirname, "../../..")
const native = resolve(root, "apps/native/assets")
const web = resolve(root, "apps/web/public")
await mkdir(native, { recursive: true })
const source = await readFile(resolve(root, "assets/brand/app-icon.svg"))
const mark = source
  .toString()
  .replace(/width="[^"]+" height="[^"]+" viewBox="[^"]+"/, 'width="24" height="24" viewBox="139 149 976 976"')
  .replace(/\s*<rect[^>]+\/>/, "")
const preview = new Resvg(mark).render()
assert.equal(preview.width, 24)
assert.equal(preview.pixels[12 * 4 + 3], 0)
for (const destination of [native, web]) await writeFile(resolve(destination, "brand-mark.svg"), mark)

const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256]
const directory = Buffer.alloc(6 + 16 * sizes.length)
directory.writeUInt16LE(1, 2)
directory.writeUInt16LE(sizes.length, 4)
let offset = directory.length
const images = sizes.map((size, index) => {
  const image = new Resvg(source, { fitTo: { mode: "width", value: size }, font: { loadSystemFonts: false } }).render()
  assert.equal(image.width, size)
  assert.equal(image.pixels[3], 0)
  assert.deepEqual([...image.pixels.subarray(size * 2, size * 2 + 4)], [255, 255, 255, 255])
  const png = image.asPng()
  const entry = 6 + index * 16
  directory[entry] = directory[entry + 1] = size % 256
  directory.writeUInt16LE(1, entry + 4)
  directory.writeUInt16LE(32, entry + 6)
  directory.writeUInt32LE(png.length, entry + 8)
  directory.writeUInt32LE(offset, entry + 12)
  offset += png.length
  return png
})
await writeFile(resolve(native, "app-icon.ico"), Buffer.concat([directory, ...images]))
await writeFile(resolve(native, "app-icon.png"), images.at(-1)!)
await writeFile(resolve(native, "tray.png"), images[sizes.indexOf(32)])
await writeFile(resolve(web, "app-icon.png"), images.at(-1)!)
await writeFile(resolve(web, "favicon.png"), images[sizes.indexOf(32)])

const icons = {
  Check,
  CircleAlert,
  Copy,
  Download,
  Eye,
  EyeOff,
  History,
  Languages,
  ListChecks,
  Minus,
  Moon,
  PanelBottomClose,
  Pause,
  Play,
  Printer,
  Settings2,
  Square,
  Sun,
  SunMoon,
  X
}
const svg = Object.entries(icons).map(([name, Icon]) => [name, renderToStaticMarkup(<Icon strokeWidth={1.75} />)])
await writeFile(resolve(native, "lucide.json"), JSON.stringify(Object.fromEntries(svg), null, 2) + "\n")
