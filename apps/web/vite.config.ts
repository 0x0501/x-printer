import { readFileSync } from "node:fs"
import { paraglideVitePlugin } from "@inlang/paraglide-js"
import tailwindcss from "@tailwindcss/vite"
import { tanstackStart } from "@tanstack/react-start/plugin/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

export default defineConfig({
  resolve: { tsconfigPaths: true },
  plugins: [
    {
      name: "font-licenses",
      apply: "build",
      generateBundle() {
        if (this.environment.name !== "client") return
        const files = {
          "noto-sans-sc": "@expo-google-fonts/noto-sans-sc/LICENSE_FONT",
          "liberation-sans": "pdfjs-dist/standard_fonts/LICENSE_LIBERATION"
        }
        for (const [name, path] of Object.entries(files)) {
          const source = readFileSync(new URL(`./node_modules/${path}`, import.meta.url))
          this.emitFile({ type: "asset", fileName: `licenses/${name}.txt`, source })
        }
      }
    },
    paraglideVitePlugin({
      project: "./project.inlang",
      outdir: "./src/paraglide",
      strategy: ["localStorage", "baseLocale"],
      emitTsDeclarations: true
    }),
    tailwindcss(),
    tanstackStart({ server: { build: { inlineCss: true } } }),
    react()
  ]
})
