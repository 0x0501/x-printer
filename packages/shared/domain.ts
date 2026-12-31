import { z } from "zod"

export const papers = ["A4", "A3", "A5", "Letter"] as const
export const colorModes = ["both", "mono", "color"] as const
export type ColorMode = (typeof colorModes)[number]
export type PrintPolicy = { printerId: string | null; colorMode: ColorMode }
export const maxMargin = 50
const distance = z.int().min(0).max(maxMargin)
const margins = z.strictObject({ top: distance, right: distance, bottom: distance, left: distance })
const size = z.number().min(0.1).max(420)
const offset = z.number().min(-420).max(420)
export const printLayout = z.strictObject({
  horizontal: z.enum(["left", "center", "right"]).optional().describe("Horizontal alignment. Defaults to center."),
  vertical: z.enum(["top", "center", "bottom"]).optional().describe("Vertical alignment. Defaults to center."),
  width: size.optional().describe("Maximum width in mm after rotation, within the margins."),
  height: size.optional().describe("Maximum height in mm after rotation, within the margins."),
  scale: z.number().min(1).max(100).optional().describe("Percent of the fitted size. Defaults to 100."),
  offsetX: offset.optional().describe("Shift after alignment in mm. Positive moves right, negative moves left."),
  offsetY: offset.optional().describe("Shift after alignment in mm. Positive moves down, negative moves up."),
  rotation: z.literal([0, 90, 180, 270]).optional().describe("Extra clockwise rotation in degrees before fitting.")
})
export type PrintLayout = z.infer<typeof printLayout>
export const printSettings = z.strictObject({
  kind: z.enum(["docx", "image", "pdf"]),
  paper: z.enum(papers),
  orientation: z.enum(["portrait", "landscape"]),
  color: z.boolean(),
  copies: z.int().min(1).max(99),
  duplex: z.boolean(),
  manualDuplex: z.boolean().optional(),
  reloadOrder: z.enum(["reverse", "same"]).optional(),
  margin: z.union([distance, margins]),
  layout: printLayout.optional()
})
export function validSides(value: Pick<Settings, "duplex" | "manualDuplex" | "reloadOrder">) {
  return value.manualDuplex ? !value.duplex : !value.reloadOrder
}

export const settingsSchema = printSettings.refine(
  value =>
    validSides(value) &&
    (value.kind === "docx" ? !value.layout : !value.duplex && value.copies === 1 && value.margin === 0)
)

export type Settings = z.infer<typeof printSettings>
export type Margins = z.infer<typeof margins>

export function pageMargins(margin: Settings["margin"]): Margins {
  return typeof margin === "number" ? { top: margin, right: margin, bottom: margin, left: margin } : margin
}

export type Printer = { name: string; color: boolean; duplex: boolean }
export const printerFaults = ["paper_out", "paper_jam", "offline", "attention"] as const
export type WindowsQueue = {
  status: number
  attributes: number
  unreadable?: boolean
  blocker?: { id: number; status?: number; printed: number; job?: string; ref?: string }
}

const printerFlags = [
  [1, "PAUSED"],
  [2, "ERROR"],
  [4, "PENDING_DELETION"],
  [8, "PAPER_JAM"],
  [16, "PAPER_OUT"],
  [64, "PAPER_PROBLEM"],
  [128, "OFFLINE"],
  [0x1000, "NOT_AVAILABLE"],
  [0x40000, "NO_TONER"],
  [0x100000, "USER_INTERVENTION"],
  [0x400000, "DOOR_OPEN"]
] as const
const spoolFlags = [
  [1, "PAUSED"],
  [2, "ERROR"],
  [4, "DELETING"],
  [8, "SPOOLING"],
  [16, "PRINTING"],
  [32, "OFFLINE"],
  [64, "PAPEROUT"],
  [128, "PRINTED"],
  [256, "DELETED"],
  [512, "BLOCKED_DEVQ"],
  [1024, "USER_INTERVENTION"],
  [0x800, "RESTART"],
  [0x1000, "COMPLETE"],
  [0x2000, "RETAINED"],
  [0x4000, "RENDERING_LOCALLY"]
] as const

export function windowsFlags(kind: "printer" | "job", status: number) {
  return (kind === "printer" ? printerFlags : spoolFlags)
    .filter(([mask]) => status & mask)
    .map(([, flag]) => flag)
    .join("|")
}

export type QueueRemoval = {
  id: string
  version: number
  ref: string
  job: string
  attempt: number
  jobState: JobState
  spoolId: number
  status: number
  printed: number
  requestedAt: number
  state: "pending" | "sent" | "accepted" | "changed" | "failed" | "expired" | "unknown"
  error?: number
}
export const diagnosticCodes = [
  "crash",
  "panic",
  "storage",
  "discovery",
  "heartbeat",
  "websocket",
  "claim",
  "download",
  "invalid_pdf",
  "approval",
  "lease",
  "printing",
  "report",
  "reconciliation"
] as const
export type Diagnostic = {
  device: string
  ip: string | null
  localIp: string | null
  mac: string | null
  code: (typeof diagnosticCodes)[number] | "printer_status" | "queue_removal"
  job: string | null
  status: number | null
  detail: string | null
  occurredAt: string
  receivedAt: string
}
export type Destination = Printer & { id: string }
export type Access = {
  submissionScope: string
  name: string
  printers: Destination[]
  fixedPrinter: boolean
  colorMode: ColorMode
  expiresAt: string | null
}
export type Code = PrintPolicy & {
  id: string
  name: string
  enabled: boolean
  startsAt: string
  expiresAt: string | null
  url: string
}
export type ApiKey = Pick<Code, "id" | "name" | "enabled" | "startsAt" | "expiresAt"> & {
  protocol: "http" | "mcp"
  printerIds: string[] | null
  suffix: string
}
export const jobStates = [
  "queued",
  "leased",
  "printing",
  "awaiting_reload",
  "review",
  "completed",
  "failed",
  "cancelled"
] as const
export type JobState = (typeof jobStates)[number]
export const reviewActions = ["mark_printed", "requeue", "cancel"] as const
export type ReviewAction = (typeof reviewActions)[number]
export const eventSources = ["submission", "device", "timeout", "admin", "owner", "http", "mcp", "snapshot"] as const
export const jobReasons = [
  ...printerFaults,
  "lease_timeout",
  "capability",
  "invalid_pdf",
  "reconciliation",
  "download",
  "approval",
  "printing"
] as const
export type JobEvent = {
  state: JobState
  attempt: number
  source: (typeof eventSources)[number]
  reason: (typeof jobReasons)[number] | null
  at: string
}
export const printerProblems = [...printerFaults, "disabled", "not_ready", "capability"] as const
export type QueueStatus = {
  waitMinutes: number
  blockedByReview: boolean
  printerProblem: (typeof printerProblems)[number] | null
}
export type JobTracking = { id: string; trackingToken: string }
export type ManualProgress = {
  side: "front" | "back"
  sheets: number
  reloadOrder: "reverse" | "same"
}
export type Status = QueueStatus & {
  manualDuplex: ManualProgress | null
  blockedByReload: boolean
  id: string
  state: JobState
  attempt: number
  events: JobEvent[]
  pages: number
  copies: number
  createdAt: string
  ahead: number
  destination: string
}
export type Station = {
  id: string
  remark: string
  version: number
  authorized: boolean
  paired: boolean
  seen: string | null
}
export type JobClient = {
  device: string | null
  ip: string | null
  timeZone: string | null
  region: string | null
  locale: string | null
  mac: string | null
  userAgent: string | null
}
export type JobRecord = Pick<QueueStatus, "printerProblem" | "waitMinutes"> & {
  id: string
  manualDuplex: ManualProgress | null
  blockingJobId: string | null
  printer: string
  state: JobState
  createdAt: string
  finishedAt: string | null
  hasFile: boolean
  client: JobClient
  detail: string | null
  attempt: number
  pages: number
  settings: Settings
}
export type JobHistory = { jobs: JobRecord[]; next: number | null }
export type StoredFile = {
  id: string
  name: string
  source: string
  bytes: number
  storedBytes: number
  pages: number
  createdAt: string
} & ({ kind: "jobs"; state: JobState; settings: Settings } | { kind: "uploads"; expiresAt: string })
export function canDeleteJobFile(state: JobState) {
  return state === "completed" || state === "failed" || state === "cancelled"
}
export type Dashboard = {
  apiKeys: ApiKey[]
  codes: Code[]
  stations: Station[]
  printers: (Destination & {
    deviceId: string
    enabled: boolean
    online: boolean
    fault: (typeof printerFaults)[number] | null
    windows: WindowsQueue | null
    removal: QueueRemoval | null
    seen: string
    timeoutSeconds: number
  })[]
  jobs: JobRecord[]
}

export function compatible(printer: Printer, settings: Pick<Settings, "color" | "duplex">) {
  return (!settings.color || printer.color) && (!settings.duplex || printer.duplex)
}

export function jobColor(mode: ColorMode, settings: Pick<Settings, "kind" | "color">) {
  return mode === "color" || (mode === "both" && settings.kind === "docx" && settings.color)
}

export function permitsJob(policy: PrintPolicy, target: string, settings: Settings) {
  return (
    (policy.printerId === null || policy.printerId === target) &&
    jobColor(policy.colorMode, settings) === settings.color
  )
}

export const pageSubsets = ["all", "odd", "even"] as const
export type PageSubset = (typeof pageSubsets)[number]

export function pageNumbers(range: string, total: number, subset: PageSubset = "all") {
  if (range === "odd" || range === "even") {
    if (subset !== "all" && subset !== range) return []
    subset = range
    range = ""
  }
  const included = (page: number) => subset === "all" || page % 2 === (subset === "odd" ? 1 : 0)
  if (total < 1 || total > 200) return []
  if (!range) return Array.from({ length: total }, (_, index) => index + 1).filter(included)
  const result = new Set<number>()
  for (const part of range.split(/[,，]/)) {
    const match = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(part.trim())
    if (!match) return []
    const first = Number(match[1])
    const last = Number(match[2] ?? first)
    if (first < 1 || last < first || last > total) return []
    for (let page = first; page <= last; page++) result.add(page)
  }
  return [...result].filter(included).sort((left, right) => left - right)
}
