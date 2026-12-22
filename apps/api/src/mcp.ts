import {
  acceptedContent,
  CLIENT_CAPABILITIES_META_KEY,
  createMcpHandler,
  inputRequired,
  McpServer,
  type CallToolResult,
  type ClientCapabilities
} from "@modelcontextprotocol/server"
import { z } from "zod"
import { HttpError } from "@/api/http"
import { decodeFiles, jobInput, printerInput, printInput, uploadInput, type Printing } from "@/api/printing"
import { maxUploadBody } from "@/api/storage"

const choosePrinter =
  "Ask the user which printer to use. Never select a printer automatically, even if only one is available."
const readOnly = { readOnlyHint: true, openWorldHint: false }

function toolError(error: unknown): CallToolResult {
  const code = error instanceof HttpError ? error.message : "server"
  return { isError: true, content: [{ type: "text", text: code }] }
}

async function result(action: () => Promise<Record<string, unknown>>): Promise<CallToolResult> {
  try {
    const data = await action()
    return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data }
  } catch (error) {
    return toolError(error)
  }
}

function createServer(service: Printing) {
  const server = new McpServer(
    { name: "x-printer", version: "1.0.0" },
    { instructions: `Use upload_files before print_files. ${choosePrinter}` }
  )
  server.registerTool(
    "list_printers",
    {
      description: `List available authorized printers by their administrator-assigned name. ${choosePrinter}`,
      inputSchema: z.strictObject({}),
      annotations: readOnly
    },
    () => result(service.listPrinters)
  )
  server.registerTool(
    "get_printer_status",
    {
      description: "Check the printer's current availability, fault, color and duplex support by name.",
      inputSchema: printerInput,
      annotations: readOnly
    },
    input => result(() => service.getPrinter(input))
  )
  server.registerTool(
    "upload_files",
    {
      description:
        "Upload one or more PDF or image files (30 MiB total). Returns a private key for each file valid for 24 hours. Does not print.",
      inputSchema: uploadInput,
      annotations: { destructiveHint: false, openWorldHint: false }
    },
    input => result(() => service.upload(decodeFiles(input)))
  )
  server.registerTool(
    "print_files",
    {
      description: `Print files from upload_files as one physical job and return its id. ${choosePrinter} Defaults to all pages, landscape, one copy, A4. Do not retry automatically.`,
      inputSchema: printInput.partial({ printer: true }),
      annotations: { destructiveHint: true, idempotentHint: false }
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
          isError: true,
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
      description: "Check a job created with this key, including state and number of jobs ahead.",
      inputSchema: jobInput,
      annotations: readOnly
    },
    input => result(() => service.getJob(input))
  )
  server.registerTool(
    "cancel_print",
    {
      description: "Try cancelling a job before printing is approved. Check cancelled and state in the response.",
      inputSchema: jobInput,
      annotations: { destructiveHint: true, idempotentHint: true }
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
