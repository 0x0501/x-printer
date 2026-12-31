import {
  acceptedContent,
  CLIENT_CAPABILITIES_META_KEY,
  createMcpHandler,
  inputRequired,
  McpServer,
  type ClientCapabilities,
  type ToolErrorResult
} from "@modelcontextprotocol/server"
import { eventSources, jobReasons, jobStates, printerFaults, printerProblems } from "@x-printer/shared"
import { z } from "zod"
import { HttpError } from "@/api/http"
import {
  confirmInput,
  decodeFiles,
  historyInput,
  jobInput,
  printerInput,
  printInput,
  requestIdSchema,
  resolveInput,
  uploadInput,
  type Printing
} from "@/api/printing"
import { maxUploadBody } from "@/api/storage"

const choosePrinter =
  "Ask the user which printer to use. Never select a printer automatically, even if only one is available."
const trackJob =
  "Call get_print_progress immediately with the submitted or recovered job id. Keep checking every 5 seconds while queued, leased or printing. Space checks up to 30 seconds apart if unchanged. Only completed confirms success."
const reloadChoice = z.object({
  confirmed: z.boolean().describe("I have reloaded the stack and am ready to print the backs.")
})
const reloadInstructions =
  "For two-sided printing with paper reloading, use manualDuplex=true and duplex=false, even if the driver advertises duplex. At awaiting_reload call confirm_paper_reload with id and attempt, omitting confirmed to ask the user. Never confirm before the user has reloaded the stack."
const reviewChoice = z.object({ action: resolveInput.shape.action })
const reviewOptions =
  "Choose mark_printed if all copies of the current pass printed. Choose requeue to repeat only the current pass if nothing from this pass printed and nothing is pending. Choose cancel to close the job in X Printer. Windows may still print pages already sent."
const readOnly = { readOnlyHint: true, openWorldHint: false }
const printerInfo = z.strictObject({
  id: z.uuid().describe("Printer registry ID. Pass the name as printer in tool calls."),
  name: z.string(),
  color: z.boolean(),
  duplex: z.boolean()
})
const jobState = z.enum(jobStates)
const jobSummary = jobInput.extend({
  state: jobState,
  destination: z.string(),
  pages: z.int().positive().describe("Selected pages per copy."),
  copies: z.int().positive(),
  createdAt: z.iso.datetime()
})

const recovery: Record<string, string> = {
  printer_missing: "Check the exact name and this key's access with list_printers.",
  printer_changed: "Refresh list_printers and ask the user to choose the current destination.",
  no_available_printers:
    "No authorized printer is ready. Check a known name with get_printer_status or try listing later.",
  capability:
    "Check online, fault, color and duplex with get_printer_status. Ask before changing the requested settings.",
  selection_cancelled: "Printer selection stopped. No job was submitted.",
  file_missing: "Check the upload key and its expiresAt under this MCP connection. Upload expired files again.",
  file_type: "Provide an unencrypted PDF or a PNG, JPEG or WebP image up to 25 megapixels.",
  pdf: "Provide a readable, unencrypted PDF. Export the source to PDF again if needed.",
  large: "Reduce the files so the input, converted batch and final PDF each fit in 30 MiB.",
  sheets: "Use at most 200 sheets including copies for manual duplex.",
  reload_required:
    "Ask the user to reload the paper as instructed. After explicit confirmation only, call confirm_paper_reload with the same id, attempt and confirmed=true.",
  reload_unconfirmed: "No backs were queued. Wait for the user to reload and confirm.",
  pages: "Use 1–200 pages combined before selection and at most 500 selected pages including copies.",
  range: "Count pages across files in fileKeys order, starting at 1. Use all or a selection such as 1-3,5.",
  margin: "Reduce the margins to leave printable space on the chosen paper.",
  layout_out_of_bounds:
    "No job was submitted. Reduce layout.scale or adjust offsetX and offsetY so every page stays inside the margins.",
  missing: "Check the print_files job id, the original MCP key and its current printer access.",
  review_required: `Ask the user to check the Windows queue and output tray. ${reviewOptions} Wait for their choice before calling resolve_print_job with action.`,
  review_unconfirmed: "No review decision was applied. Stop and wait for the user.",
  stale: "Read get_print_progress again. A new attempt needs a fresh user decision.",
  restricted: "The key's printer access changed. Check list_printers before choosing a destination.",
  unauthorized: "Check the MCP key's validity and permissions in X Printer.",
  submission_conflict:
    "This requestId is already in use. Look it up with list_print_jobs. Use a fresh UUID only for a new intended job.",
  server:
    "If submission is uncertain, use list_print_jobs with the original requestId or review recent jobs before retrying."
}

function supportsForm(meta: { [CLIENT_CAPABILITIES_META_KEY]?: ClientCapabilities } | undefined) {
  const elicitation = meta?.[CLIENT_CAPABILITIES_META_KEY]?.elicitation
  return Boolean(elicitation && (elicitation.form || !elicitation.url))
}

function toolError(error: unknown): ToolErrorResult {
  const code = error instanceof HttpError ? error.message : "server"
  const content = [{ type: "text" as const, text: code }]
  if (recovery[code]) content.push({ type: "text", text: recovery[code] })
  return { isError: true, content }
}

async function result<T extends Record<string, unknown>>(action: () => Promise<T>) {
  try {
    return { structuredContent: await action() }
  } catch (error) {
    return toolError(error)
  }
}

function createServer(service: Printing) {
  const server = new McpServer(
    {
      name: "x-printer",
      title: "X Printer",
      version: "1.4.0",
      description:
        "Find authorized printers, print PDFs and images, search print history, track jobs and resolve reviews."
    },
    {
      instructions: [
        "Match the user's choice to a name from list_printers. Ask if the choice is missing or ambiguous, even for one printer.",
        "Use the same MCP key throughout. Copy files[].key from upload_files into fileKeys for print_files in the requested order.",
        "Use orientation for the sheet and layout for content placement. For a wide invoice at the top of portrait A4, set orientation to portrait and layout.vertical to top.",
        "Save a fresh requestId before each intended job and pass it to print_files. On timeout, use list_print_jobs with that requestId.",
        "Only retry the identical request with the same requestId and key. Without a requestId, review recent jobs and ask before resubmitting.",
        trackJob,
        reloadInstructions,
        "Report blockers and state changes. blockedByReview and blockedByReload refer to earlier jobs. Use cancel_print for queued, leased or awaiting_reload jobs on request. Stop on completed, failed or cancelled.",
        "At review, pause polling, explain the latest event and call resolve_print_job with id and attempt to ask the user. Supply action only for their explicit choice on that attempt. Check progress after a decision and resume tracking after requeue. Never submit a duplicate."
      ].join(" ")
    }
  )
  server.registerTool(
    "list_printers",
    {
      title: "List available printers",
      description:
        "List enabled, online printers accessible to this key and their color and duplex capabilities. Use the chosen name as printer. For a known offline printer, use get_printer_status.",
      inputSchema: z.strictObject({}),
      outputSchema: z.strictObject({ printers: z.array(printerInfo) }),
      annotations: readOnly
    },
    () => result(service.listPrinters)
  )
  server.registerTool(
    "get_printer_status",
    {
      title: "Check printer status",
      description:
        "Look up one authorized, enabled printer by name, including when offline. Check online, fault and last contact before printing or diagnosing an unavailable destination.",
      inputSchema: printerInput,
      outputSchema: printerInfo.extend({
        online: z.boolean(),
        fault: z
          .enum(printerFaults)
          .nullable()
          .describe("Last reported fault, if recent. Check online even when fault is null."),
        seen: z.iso.datetime().describe("Last printer heartbeat in UTC.")
      }),
      annotations: readOnly
    },
    input =>
      result(async () => {
        const printer = await service.getPrinter(input)
        return { ...printer, seen: printer.seen.toISOString() }
      })
  )
  server.registerTool(
    "upload_files",
    {
      title: "Upload files for printing",
      description:
        "Stage unencrypted PDFs or PNG, JPEG and WebP images (up to 25 megapixels each) without printing. File keys work for 24 hours with this MCP key. Pass the returned requestId and ordered files[].key values to print_files.",
      inputSchema: uploadInput,
      outputSchema: z.strictObject({
        requestId: requestIdSchema.describe("Fresh UUID for one print_files submission. Save it before printing."),
        files: z.array(
          z.strictObject({
            name: z.string(),
            key: z.uuid(),
            pages: z.int().positive(),
            expiresAt: z.iso.datetime()
          })
        )
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    input => result(async () => ({ ...(await service.upload(decodeFiles(input))), requestId: crypto.randomUUID() }))
  )
  server.registerTool(
    "print_files",
    {
      title: "Submit a physical print job",
      description: `Submit one physical job on the user's chosen printer. Ask if unspecified, even for one printer. Defaults to all pages, centered on A4 landscape, one monochrome single-sided copy. Use layout to align, resize, offset or rotate each page. Pass requestId for safe retries. Recover a lost id with list_print_jobs. ${trackJob} ${reloadInstructions}`,
      inputSchema: printInput.extend({
        requestId: requestIdSchema
          .optional()
          .describe(
            "Use upload_files.requestId or a fresh UUID v4 per intended job. Reuse only with identical arguments and the same MCP key. Omitting it disables deduplication."
          ),
        printer: printerInput.shape.printer
          .optional()
          .describe("Exact name chosen by the user from list_printers. Omit only to request interactive selection.")
      }),
      outputSchema: jobInput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
    },
    async (input, context) => {
      const { inputResponses, envelope } = context.mcpReq
      const printer = input.printer ?? acceptedContent(inputResponses, "choice", printerInput)?.printer
      if (printer) return result(() => service.print({ ...input, printer }))
      if (inputResponses) return toolError(new HttpError(400, "selection_cancelled"))
      try {
        const { printers } = await service.listPrinters()
        const names = printers.map(item => item.name)
        if (!names.length) return toolError(new HttpError(409, "no_available_printers"))
        if (supportsForm(envelope)) {
          return inputRequired({
            inputRequests: {
              choice: inputRequired.elicit({
                message: "Which printer would you like to use?",
                requestedSchema: {
                  type: "object",
                  properties: { printer: { type: "string", title: "Printer", enum: names } },
                  required: ["printer"]
                }
              })
            }
          })
        }
        return {
          isError: true as const,
          content: [{ type: "text" as const, text: `printer_required. ${choosePrinter} ${JSON.stringify(names)}` }]
        }
      } catch (error) {
        return toolError(error)
      }
    }
  )
  server.registerTool(
    "list_print_jobs",
    {
      title: "Find a submitted job or list print history",
      description:
        "Find jobs visible to this MCP key, newest first. After a lost response, pass the original requestId to recover the job id. An empty result can mean submission is still in progress. Without a requestId, compare recent jobs and ask if ambiguous.",
      inputSchema: historyInput,
      outputSchema: z.strictObject({
        jobs: z.array(
          jobSummary.extend({ requestId: requestIdSchema.nullable().describe("Null for unkeyed submissions.") })
        )
      }),
      annotations: readOnly
    },
    input =>
      result(async () => {
        const jobs = await service.listJobs(input)
        return { jobs: jobs.map(job => ({ ...job, createdAt: job.createdAt.toISOString() })) }
      })
  )
  server.registerTool(
    "get_print_progress",
    {
      title: "Check print progress",
      description:
        "Read the latest state, blockers and events by job id. Keep polling submitted jobs while queued, leased or printing. At awaiting_reload use confirm_paper_reload to ask the user. Stop on completed, failed or cancelled. For review, pause and call resolve_print_job with id and attempt, omitting action to ask the user. blockedByReview concerns an earlier job.",
      inputSchema: jobInput,
      outputSchema: jobSummary.extend({
        ahead: z.int().nonnegative().describe("Earlier active jobs at this printer. Zero also occurs while printing."),
        attempt: z.int().nonnegative(),
        manualDuplex: z
          .strictObject({
            side: z.enum(["front", "back"]),
            sheets: z.int().positive(),
            reloadOrder: z.enum(["reverse", "same"])
          })
          .nullable(),
        blockedByReload: z.boolean().describe("An earlier job is waiting for paper to be reloaded."),
        blockedByReview: z.boolean().describe("An earlier job needs review before this job can start."),
        waitMinutes: z.int().nonnegative().describe("Minutes since submission for queued jobs."),
        printerProblem: z.enum(printerProblems).nullable(),
        events: z.array(
          z.strictObject({
            state: jobState,
            attempt: z.int().nonnegative(),
            source: z.enum(eventSources),
            reason: z.enum(jobReasons).nullable(),
            at: z.iso.datetime()
          })
        )
      }),
      annotations: readOnly
    },
    input =>
      result(async () => {
        const job = await service.getJob(input)
        return { ...job, createdAt: job.createdAt.toISOString() }
      })
  )
  server.registerTool(
    "confirm_paper_reload",
    {
      title: "Continue printing the backs",
      description: `${reloadInstructions} If forms are unavailable, show the reload instructions in chat. After confirmation refresh get_print_progress. Do not submit another job.`,
      inputSchema: confirmInput.extend({
        confirmed: z
          .boolean()
          .optional()
          .describe("Omit to prompt. Set true only after explicit confirmation for this job and attempt.")
      }),
      outputSchema: jobInput.extend({ state: jobState }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }
    },
    async ({ id, attempt, confirmed }, context) => {
      const { inputResponses, envelope } = context.mcpReq
      const key = `reload_${id}_${attempt}`
      if (inputResponses) {
        if (confirmed !== undefined || acceptedContent(inputResponses, key, reloadChoice)?.confirmed !== true)
          return toolError(new HttpError(400, "reload_unconfirmed"))
      } else if (confirmed === false) return toolError(new HttpError(400, "reload_unconfirmed"))
      if (inputResponses || confirmed === true) return result(() => service.confirm({ id, attempt, confirmed: true }))
      try {
        const job = await service.getJob({ id })
        if (job.state !== "awaiting_reload" || job.attempt !== attempt || !job.manualDuplex)
          throw new HttpError(409, "stale")
        const { sheets, reloadOrder } = job.manualDuplex
        const message = `Wait for all ${sheets} sheets for job ${id} on ${JSON.stringify(job.destination)}. Reload the full stack to print on the blank side. Feed the ${reloadOrder === "same" ? "first" : "last"} printed sheet first. Confirm here to continue.`
        if (!supportsForm(envelope)) {
          const error = toolError(new HttpError(400, "reload_required"))
          error.content.push({ type: "text", text: message })
          return error
        }
        return inputRequired({
          inputRequests: { [key]: inputRequired.elicit({ message, requestedSchema: reloadChoice }) }
        })
      } catch (error) {
        return toolError(error)
      }
    }
  )
  server.registerTool(
    "resolve_print_job",
    {
      title: "Resolve a print job awaiting review",
      description: `For state review, pass id and attempt from get_print_progress to request a human decision. Check the Windows queue and output tray with the user. ${reviewOptions} On review_required ask in chat. Respect dismissal. After a decision, stale or a lost response, refresh get_print_progress.`,
      inputSchema: resolveInput.extend({
        action: reviewChoice.shape.action
          .optional()
          .describe("Omit to ask the user. Pass only the user's explicit choice for this job and attempt.")
      }),
      outputSchema: jobInput.extend({ state: jobState }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }
    },
    async ({ id, attempt, action }, context) => {
      const { inputResponses, envelope } = context.mcpReq
      const key = `review_${id}_${attempt}`
      if (inputResponses) {
        const choice = acceptedContent(inputResponses, key, reviewChoice)
        if (!choice || action) return toolError(new HttpError(400, "review_unconfirmed"))
        return result(() => service.resolve({ id, attempt, action: choice.action }))
      }
      if (action) return result(() => service.resolve({ id, attempt, action }))
      try {
        const job = await service.getJob({ id })
        if (job.state !== "review" || job.attempt !== attempt) throw new HttpError(409, "stale")
        if (!supportsForm(envelope)) return toolError(new HttpError(400, "review_required"))
        return inputRequired({
          inputRequests: {
            [key]: inputRequired.elicit({
              message: `Check the Windows queue and output tray for job ${id} on ${JSON.stringify(job.destination)} (attempt ${attempt}, ${job.copies} × ${job.pages} pages). ${reviewOptions} Dismiss this form to leave the job in review.`,
              requestedSchema: reviewChoice
            })
          }
        })
      } catch (error) {
        return toolError(error)
      }
    }
  )
  server.registerTool(
    "cancel_print",
    {
      title: "Cancel a pending print job",
      description:
        "Cancel a queued, leased or awaiting_reload job on user request. Already cancelled jobs return cancelled=true. If false, refresh get_print_progress. For review, use resolve_print_job to confirm the user's choice for the current attempt.",
      inputSchema: jobInput,
      outputSchema: jobInput.extend({ cancelled: z.boolean(), state: jobState }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
    },
    input => result(() => service.cancel(input))
  )
  return server
}

export function handleMcp(request: Request, service: Printing) {
  const handler = createMcpHandler(() => createServer(service), {
    legacy: "stateless",
    maxRequestBodySize: maxUploadBody
  })
  return handler.fetch(request)
}
