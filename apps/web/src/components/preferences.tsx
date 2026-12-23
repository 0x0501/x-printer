import { Moon, Sun, SunMoon } from "lucide-react"
import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { m } from "@/paraglide/messages.js"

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
