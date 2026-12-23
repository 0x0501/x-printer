import {
  acceptedContent,
  CLIENT_CAPABILITIES_META_KEY,
  createMcpHandler,
  inputRequired,
  McpServer,
  type ClientCapabilities,
  type ToolErrorResult
} from "@modelcontextprotocol/server"
import { jobStates, printerFaults } from "@x-printer/shared"
import { z } from "zod"
import { HttpError } from "@/api/http"
import { decodeFiles, jobInput, printerInput, printInput, uploadInput, type Printing } from "@/api/printing"
import { maxUploadBody } from "@/api/storage"

const choosePrinter =
  "Ask the user which printer to use. Never select a printer automatically, even if only one is available."
const readOnly = { readOnlyHint: true, openWorldHint: false }
const printerInfo = z.strictObject({
  id: z.uuid().describe("Printer registry ID. Pass the name as printer in tool calls."),
  name: z.string(),
  color: z.boolean(),
  duplex: z.boolean()
})
const jobState = z.enum(jobStates)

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
  pages: "Use 1–200 pages combined before selection and at most 500 selected pages including copies.",
  range: "Count pages across files in fileKeys order, starting at 1. Use all or a selection such as 1-3,5.",
  margin: "Reduce the margins to leave printable space on the chosen paper.",
  missing: "Check the print_files job id, the original MCP key and its current printer access.",
  restricted: "The key's printer access changed. Check list_printers before choosing a destination.",
  unauthorized: "Check the MCP key's validity and permissions in X Printer.",
  submission_conflict: "Ask the user or administrator to check Print history before another submission.",
  server: "If submission is uncertain, ask the user or administrator to check Print history before trying again."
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
      version: "1.0.0",
      description: "Find authorized printers, print PDFs and images on physical devices, and track or cancel your jobs."
    },
    {
      instructions: [
        "Match the user's choice to a name from list_printers. Ask if the choice is missing or ambiguous, even for one printer.",
        "Use the same MCP key throughout. Copy files[].key from upload_files into fileKeys for print_files in the requested order.",
        "Save the job id. For an existing job, call get_print_progress or, on request, cancel_print directly.",
        "If submission times out without an id, ask the user or administrator to check Print history before resubmitting."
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
        "Stage unencrypted PDFs or PNG, JPEG and WebP images (up to 25 megapixels each) without printing. Returns files in input order. Each key works for 24 hours with this MCP key. Pass files[].key to print_files.",
      inputSchema: uploadInput,
      outputSchema: z.strictObject({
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
    input => result(() => service.upload(decodeFiles(input)))
  )
  server.registerTool(
    "print_files",
    {
      title: "Submit a physical print job",
      description:
        "Submit one physical job on the user's chosen printer. Ask if unspecified, even for one printer. Defaults to all pages, A4 landscape, one monochrome single-sided copy. Never retry automatically. Track the returned id with get_print_progress.",
      inputSchema: printInput.extend({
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
        const meta: { [CLIENT_CAPABILITIES_META_KEY]?: ClientCapabilities } | undefined = envelope
        const elicitation = meta?.[CLIENT_CAPABILITIES_META_KEY]?.elicitation
        if (elicitation && (elicitation.form || !elicitation.url)) {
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
    "get_print_progress",
    {
      title: "Check print progress",
      description:
        "Look up a job submitted with this MCP key by its print_files id. Use state to report progress. Only completed confirms success. A review job needs an administrator to check the output.",
      inputSchema: jobInput,
      outputSchema: jobInput.extend({
        state: jobState,
        destination: z.string(),
        pages: z.int().positive().describe("Selected pages per copy."),
        copies: z.int().positive(),
        ahead: z.int().nonnegative().describe("Earlier active jobs at this printer. Zero also occurs while printing."),
        createdAt: z.iso.datetime()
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
    "cancel_print",
    {
      title: "Cancel a pending print job",
      description:
        "Cancel a specific job on user request. Only queued and leased jobs can be stopped. Already cancelled jobs return cancelled=true. If false, report the returned state.",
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
