import { ScriptOnce } from "@tanstack/react-router"
import { useState } from "react"
import { baseLocale, localStorageKey } from "@/paraglide/runtime.js"

const progressScript = `(() => {
  const bar = document.querySelector(".boot-progress")
  try {
    const locale = localStorage.getItem("${localStorageKey}")
    const access = location.pathname === "/" && (location.hash.includes("access=") || sessionStorage.getItem("access"))
    if (access || (locale && locale !== "${baseLocale}")) document.documentElement.dataset.splash = ""
  } catch {}
  const assets = document.querySelectorAll('link[rel="stylesheet"], link[rel="modulepreload"], .boot img')
  const steps = assets.length + 1
  let loaded = 0
  const advance = () => {
    if (bar.getAttribute("aria-valuenow") === "100") return
    const percent = Math.round(++loaded / steps * 100)
    bar.setAttribute("aria-valuenow", percent)
    bar.style.setProperty("--progress", percent + "%")
  }
  for (const asset of assets) {
    if (asset.sheet || asset.complete || performance.getEntriesByName(asset.href || asset.src).length) advance()
    else asset.addEventListener("load", advance, { once: true })
  }
})()`

export function Boot({ ready, inline }: { ready: boolean; inline: boolean }) {
  const [finished, setFinished] = useState(false)
  if (finished || (ready && matchMedia("(prefers-reduced-motion: reduce)").matches)) return null
  return (
    <div className="boot" data-inline={inline} aria-hidden={ready} onAnimationEnd={() => setFinished(true)}>
      <img src="/brand-mark.svg" width="56" height="56" alt="" />
      <div
        className="boot-progress"
        role="progressbar"
        aria-label="X Printer"
        aria-valuenow={ready ? 100 : undefined}
        suppressHydrationWarning
      />
      <ScriptOnce>{progressScript}</ScriptOnce>
    </div>
  )
}
