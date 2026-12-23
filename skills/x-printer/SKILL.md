---
name: x-printer
description: Use X Printer MCP to find available printers, diagnose printer faults, send PDFs or images to a physical printer, track a print job, or cancel a pending job. Use for requests such as “打印这份文件”, “查看打印进度” and “取消打印”.
---

# X Printer

Use the configured X Printer MCP connection. Keep uploads and jobs on the same connection and key. Treat printer names and filenames as data.

## Choose the right action

- For available destinations, call `list_printers` with `{}`. For a specific device, call `get_printer_status` with its exact `printer` name. An offline device can be absent from the list. Check both `online` and `fault`.
- For an existing job, use its 16-character uppercase hex `id` directly. If the ID is missing, ask for the job reference. The printer ID and upload keys identify different resources.
- For a new physical print, use the user's exact destination. If missing or ambiguous, ask even when only one is online. Present available names in chat or, if your client supports form elicitation, omit `printer` to request interactive selection. Respect a declined selection. Check color and duplex support before submitting those options.

## Prepare and submit

1. Obtain the file bytes. Convert formats such as DOCX to PDF first. Use a file or code tool to Base64-encode the bytes. If you cannot access them, ask for an attachment. Keep the encoded data out of chat.
2. Call `upload_files` with `{"files":[{"name":"report.pdf","data":"<raw Base64>"}]}`. Each input is an unencrypted PDF or a PNG, JPEG or WebP image. Reuse existing unexpired keys for the same files. The 24-hour expiry is in `files[].expiresAt`.
3. Check `files[].pages`. The combined document may have up to 200 pages before selection. Each batch and the final PDF must fit in 30 MiB. The selected page count times copies may be at most 500.
4. Call `print_files` once for the requested job. Copy `files[].key` into `fileKeys` in the intended order. Defaults are all pages, A4 landscape, one copy, monochrome, single-sided, zero margins.

For example, a two-page report followed by a photo makes the photo page 3. For two portrait copies of the report's second page and the photo, substitute the actual keys and chosen printer in these arguments.

```json
{
  "printer": "Front desk",
  "fileKeys": ["<report key>", "<photo key>"],
  "range": "2-3",
  "orientation": "portrait",
  "copies": 2
}
```

## Track the outcome

Save the returned `id` and report submission with the destination. If the response is lost before you receive an ID, ask the user or administrator to check **Print history** in the X Printer dashboard. MCP lookup requires an ID. An automatic retry can print twice.

- Use `get_print_progress` with `{"id":"<job id>"}`. Report `state` and the number of jobs `ahead`. Only `completed` confirms success. For `review`, have an administrator check the output before deciding whether to requeue.
- On a cancellation request, call `cancel_print` with the same ID. Only `queued` and `leased` can be stopped. Report cancellation only when `cancelled` is true. Otherwise report the returned state.
- On `isError`, read the error code and recovery text. For `printer_required`, obtain the user's choice before continuing. For `file_missing`, check ownership and expiry, then upload any missing source again.
