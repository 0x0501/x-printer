import { Link, useLocation } from "@tanstack/react-router"
import { Tooltip } from "radix-ui"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { Boot } from "@/components/boot"
import { LanguageContext, LanguageMenu, ThemeButton } from "@/components/preferences"
import { ScrollArea } from "@/components/ui/scroll-area"
import { m } from "@/paraglide/messages.js"
import { baseLocale, getLocale, localStorageKey, setLocale, type Locale } from "@/paraglide/runtime.js"

export function Shell({ children }: { children: ReactNode }) {
  const path = useLocation({ select: location => location.pathname })
  const viewport = useRef<HTMLDivElement>(null)
  useEffect(() => {
    viewport.current?.scrollTo(0, 0)
  }, [path])
  const [locale, setLanguage] = useState<Locale>()
  useEffect(() => {
    const root = document.documentElement
    const sync = (event: StorageEvent) => {
      if (event.key === localStorageKey || event.key === null) setLanguage(getLocale())
    }
    const pointer = () => {
      root.dataset.input = "pointer"
    }
    const keyboard = () => {
      root.dataset.input = "keyboard"
    }
    document.addEventListener("pointerdown", pointer, true)
    document.addEventListener("keydown", keyboard, true)
    window.addEventListener("storage", sync)
    setLanguage(getLocale())
    return () => {
      document.removeEventListener("pointerdown", pointer, true)
      document.removeEventListener("keydown", keyboard, true)
      window.removeEventListener("storage", sync)
      delete root.dataset.input
    }
  }, [])
  useEffect(() => {
    if (locale) document.documentElement.lang = locale === "zh" ? "zh-CN" : locale
  }, [locale])
  async function changeLanguage(next: Locale) {
    await setLocale(next, { reload: false })
    setLanguage(getLocale())
  }
  const publicPage = path === "/" || path === "/jobs"
  const language = locale ?? baseLocale
  return (
    <Tooltip.Provider delayDuration={350}>
      <Boot ready={!!locale} inline={publicPage} />
      <header className="topbar">
        <Link to="/" className="brand" aria-label="X Printer">
          <img src="/brand-mark.svg" width="20" height="20" alt="" />
          <span>X Printer</span>
        </Link>
        <nav>
          <Link to="/" activeOptions={{ exact: true }}>
            {m.home({}, { locale: language })}
          </Link>
          <Link to="/jobs">{m.track({}, { locale: language })}</Link>
          <span className="tab-indicator" aria-hidden="true" />
        </nav>
        <div className="tools">
          {locale && <LanguageMenu locale={locale} change={changeLanguage} />}
          {locale && <ThemeButton />}
        </div>
      </header>
      <main>
        <ScrollArea className="h-[calc(100dvh-var(--header))]" viewportProps={{ ref: viewport }}>
          <LanguageContext.Provider value={language}>{(publicPage || locale) && children}</LanguageContext.Provider>
        </ScrollArea>
      </main>
    </Tooltip.Provider>
  )
}
