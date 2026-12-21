import { Link, useLocation } from "@tanstack/react-router"
import { Settings2 } from "lucide-react"
import { Tooltip } from "radix-ui"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { LanguageContext, LanguageMenu, ThemeButton } from "@/components/preferences"
import { ScrollArea } from "@/components/ui/scroll-area"
import { m } from "@/paraglide/messages.js"
import { getLocale, localStorageKey, setLocale, type Locale } from "@/paraglide/runtime.js"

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
  if (!locale)
    return (
      <div className="boot">
        <img src="/app-icon.png" width="48" alt="X Printer" />
      </div>
    )
  return (
    <Tooltip.Provider delayDuration={350}>
      <header className="topbar">
        <Link to="/" className="brand" aria-label="X Printer">
          <img src="/brand-mark.svg" width="20" height="20" alt="" />
          <span>X Printer</span>
        </Link>
        <nav>
          <Link to="/" activeOptions={{ exact: true }}>
            {m.home()}
          </Link>
          <Link to="/jobs">{m.track()}</Link>
          <span className="tab-indicator" aria-hidden="true" />
        </nav>
        <div className="tools">
          <Link to="/admin" className="admin-link" aria-label={m.admin()}>
            <Settings2 size={16} />
            <span>{m.admin()}</span>
          </Link>
          <LanguageMenu locale={locale} change={changeLanguage} />
          <ThemeButton />
        </div>
      </header>
      <main>
        <ScrollArea className="h-[calc(100dvh-var(--header))]" viewportProps={{ ref: viewport }}>
          <LanguageContext.Provider value={locale}>{children}</LanguageContext.Provider>
        </ScrollArea>
      </main>
    </Tooltip.Provider>
  )
}
