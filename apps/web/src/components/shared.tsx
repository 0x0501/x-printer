import { useState } from "react"
import { Check, CircleAlert, Copy, LoaderCircle } from "lucide-react"
import { m } from "@/paraglide/messages.js"
import { Button } from "./ui/button"

export function Busy() {
  return <div className="flex items-center justify-center gap-2 py-12 text-muted-foreground" role="status"><LoaderCircle className="animate-spin" size={20} />{m.loading()}</div>
}

export function ErrorText({ text }: { text?: string }) {
  return text && <p className="error" role="alert"><CircleAlert size={16} />{text}</p>
}

export function useCopy(text: string, label: string) {
  const [copied, setCopied] = useState(false)
  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      const target = document.createElement("textarea")
      target.value = text
      document.body.append(target)
      target.select()
      const success = document.execCommand("copy")
      target.remove()
      if (!success) return void window.prompt(label, text)
    }
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }
  return { copy, copied }
}

export function CopyButton({ text, label = m.copy() }: { text: string; label?: string }) {
  const { copy, copied } = useCopy(text, label)
  return <Button variant="ghost" label={copied ? m.copied() : label} onClick={copy}>
    {copied ? <Check className="text-positive" /> : <Copy />}
  </Button>
}
