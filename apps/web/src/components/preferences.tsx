import { Languages, Monitor, Moon, Sun, SunMoon } from "lucide-react"
import { createContext, useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { m } from "@/paraglide/messages.js"
import { isLocale, locales, type Locale } from "@/paraglide/runtime.js"

export const LanguageContext = createContext<Locale>("zh")

export function LanguageMenu({ locale, change }: { locale: Locale; change: (next: Locale) => void }) {
  return <DropdownMenu modal={false}>
    <DropdownMenuTrigger asChild>
      <Button variant="ghost" label={m.language()}><Languages /></Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent className="min-w-36">
      <DropdownMenuRadioGroup value={locale} onValueChange={next => {
        if (isLocale(next) && next !== locale) change(next)
      }}>
        {locales.map(value => <DropdownMenuRadioItem key={value} value={value} lang={value === "zh" ? "zh-CN" : value}>
          {m.language_name({}, { locale: value })}
        </DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
  </DropdownMenu>
}

const themeKey = "x-printer.theme"
const darkQuery = "(prefers-color-scheme: dark)"
const themes = [
  { value: "system", label: m.theme_system, icon: Monitor },
  { value: "light", label: m.theme_light, icon: Sun },
  { value: "dark", label: m.theme_dark, icon: Moon }
] as const
type Theme = (typeof themes)[number]["value"]

export const themeScript = `(() => {
  let theme
  try { theme = localStorage.getItem("${themeKey}") } catch {}
  document.documentElement.dataset.theme = theme === "light" || theme === "dark"
    ? theme : matchMedia("${darkQuery}").matches ? "dark" : "light"
})()`

function preference(value: string | null): Theme {
  return value === "light" || value === "dark" ? value : "system"
}

function savedTheme() {
  try { return preference(localStorage.getItem(themeKey)) } catch { return "system" }
}

export function ThemeMenu() {
  const [theme, setTheme] = useState<Theme>(savedTheme)
  const Icon = theme === "system" ? SunMoon : theme === "light" ? Sun : Moon
  useEffect(() => {
    const media = window.matchMedia(darkQuery)
    const apply = () => {
      document.documentElement.dataset.theme = theme === "system" ? media.matches ? "dark" : "light" : theme
    }
    const sync = (event: StorageEvent) => {
      if (event.key === themeKey || event.key === null) setTheme(preference(event.newValue))
    }
    apply()
    if (theme === "system") media.addEventListener("change", apply)
    window.addEventListener("storage", sync)
    return () => {
      media.removeEventListener("change", apply)
      window.removeEventListener("storage", sync)
    }
  }, [theme])
  return <DropdownMenu modal={false}>
    <DropdownMenuTrigger asChild>
      <Button variant="ghost" label={m.theme()}><Icon /></Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent className="min-w-36">
      <DropdownMenuRadioGroup value={theme} onValueChange={value => {
        const next = preference(value)
        setTheme(next)
        try { localStorage.setItem(themeKey, next) } catch {}
      }}>
        {themes.map(({ value, label, icon: OptionIcon }) => <DropdownMenuRadioItem key={value} value={value}>
          <OptionIcon />{label()}
        </DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
  </DropdownMenu>
}
