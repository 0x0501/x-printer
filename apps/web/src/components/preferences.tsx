import { Languages, Moon, Sun, SunMoon } from "lucide-react"
import { createContext, useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu"
import { m } from "@/paraglide/messages.js"
import { isLocale, locales, type Locale } from "@/paraglide/runtime.js"

export const LanguageContext = createContext<Locale>("zh")

export function LanguageMenu({ locale, change }: { locale: Locale; change: (next: Locale) => void }) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" label={m.language()}>
          <Languages />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="min-w-36">
        <DropdownMenuRadioGroup
          value={locale}
          onValueChange={next => {
            if (isLocale(next) && next !== locale) change(next)
          }}
        >
          {locales.map(value => (
            <DropdownMenuRadioItem key={value} value={value} lang={value === "zh" ? "zh-CN" : value}>
              {m.language_name({}, { locale: value })}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const themeKey = "x-printer.theme"
const darkQuery = "(prefers-color-scheme: dark)"
const themes = {
  system: { label: m.theme_system, icon: SunMoon, next: "light" },
  light: { label: m.theme_light, icon: Sun, next: "dark" },
  dark: { label: m.theme_dark, icon: Moon, next: "system" }
} as const
type Theme = keyof typeof themes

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
  try {
    return preference(localStorage.getItem(themeKey))
  } catch {
    return "system"
  }
}

export function ThemeButton() {
  const [theme, setTheme] = useState<Theme>(savedTheme)
  const { label, icon: Icon, next } = themes[theme]
  useEffect(() => {
    const media = window.matchMedia(darkQuery)
    const apply = () => {
      document.documentElement.dataset.theme = theme === "system" ? (media.matches ? "dark" : "light") : theme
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
  function cycleTheme() {
    setTheme(next)
    try {
      localStorage.setItem(themeKey, next)
    } catch {}
  }
  return (
    <Button variant="ghost" label={m.theme({ current: label(), next: themes[next].label() })} onClick={cycleTheme}>
      <Icon />
    </Button>
  )
}
