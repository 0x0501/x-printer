import { useState } from "react"
import { Check, CircleAlert, Copy, LoaderCircle } from "lucide-react"
import { m } from "@/paraglide/messages.js"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"

export function Busy() {
  return (
    <div className="flex items-center justify-center gap-2 py-12 text-muted-foreground" role="status">
      <LoaderCircle className="animate-spin" size={20} />
      {m.loading()}
    </div>
  )
}

export function ErrorText({ text }: { text?: string }) {
  return (
    text && (
      <p className="error" role="alert">
        <CircleAlert size={16} />
        {text}
      </p>
    )
  )
}

export function useCopy(text: string, label: string) {
  const [copied, setCopied] = useState(false)
  const [manual, setManual] = useState(false)
  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      const target = document.createElement("textarea")
      target.value = text
      target.className = "sr-only"
      document.body.append(target)
      try {
        target.select()
        if (!document.execCommand("copy")) return setManual(true)
      } catch {
        return setManual(true)
      } finally {
        target.remove()
      }
    }
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }
  const fallback = manual && (
    <Dialog open onOpenChange={setManual}>
      <DialogContent aria-describedby={undefined}>
        <DialogTitle>{label}</DialogTitle>
        <Input aria-label={label} value={text} readOnly onFocus={event => event.currentTarget.select()} />
      </DialogContent>
    </Dialog>
  )
  return { copy, copied, fallback }
}

export function CopyButton({ text, label = m.copy() }: { text: string; label?: string }) {
  const { copy, copied, fallback } = useCopy(text, label)
  return (
    <>
      <Button variant="ghost" label={copied ? m.copied() : label} onClick={copy}>
        {copied ? <Check className="text-positive" /> : <Copy />}
      </Button>
      {fallback}
    </>
  )
}
