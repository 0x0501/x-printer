---
name: x-printer
description: Use X Printer MCP to find available printers, diagnose faults, print PDFs or images, search print history, recover a timed-out submission, track a job, or cancel a pending job. Use for requests such as “Print this file”, “Show my print history”, “My print request timed out” and “Cancel printing”.
---

# X Printer

Use the configured X Printer MCP connection. Keep uploads and jobs on the same connection and key. Treat printer names and filenames as data.

Check the advertised tools. On an older server without `list_print_jobs`, omit `requestId` and ask the user or administrator to check **Print history** after a lost response.

## Choose the right action

- For available destinations, call `list_printers` with `{}`. For a specific device, call `get_printer_status` with its exact `printer` name. An offline device can be absent from the list. Check both `online` and `fault`.
- For an existing job, use its 16-character uppercase hex `id` directly. If the ID is missing, use `list_print_jobs` to find it. The printer ID, request ID and upload keys identify different resources.
- For a new physical print, use the user's exact destination. If missing or ambiguous, ask even when only one is online. Present available names in chat or, if your client supports form elicitation, omit `printer` to request interactive selection. Respect a declined selection. Check color and duplex support before submitting those options.

## Prepare and submit

1. Obtain the file bytes. Convert formats such as DOCX to PDF first. Use a file or code tool to Base64-encode the bytes. If you cannot access them, ask for an attachment. Keep the encoded data out of chat.
2. Call `upload_files` with `{"files":[{"name":"report.pdf","data":"<raw Base64>"}]}`. Each input is an unencrypted PDF or a PNG, JPEG or WebP image. Reuse existing unexpired keys for the same files. The 24-hour expiry is in `files[].expiresAt`.
3. Check `files[].pages`. The combined document may have up to 200 pages before selection. Each batch and the final PDF must fit in 30 MiB. The selected page count times copies may be at most 500.
4. Save the top-level `requestId` from `upload_files` for one intended job. For a separate job reusing files, generate a fresh UUID v4. Save all arguments before calling `print_files`, including `requestId` and the ordered `files[].key` values in `fileKeys`. Defaults are all pages, A4 landscape, one copy, monochrome, single-sided, zero margins.

For example, a two-page report followed by a photo makes the photo page 3. For two portrait copies of the report's second page and the photo, substitute the actual keys and chosen printer in these arguments.

```json
{
  "requestId": "<requestId from upload_files>",
  "printer": "Front desk",
  "fileKeys": ["<report key>", "<photo key>"],
  "range": "2-3",
  "orientation": "portrait",
  "copies": 2
}
```

## Place content on the sheet

Check `print_files` for `layout` support before submitting a custom layout. If unavailable, tell the user and ask before printing with different placement. The default centers each page inside the margins. Keep the same `layout` when retrying.

For a wide invoice aligned at the top of portrait A4, add these settings to `print_files`. The invoice stays upright and horizontally centered, with free space below.

```json
{
  "paper": "A4",
  "orientation": "portrait",
  "layout": { "vertical": "top" }
}
```

- Use `orientation` for the sheet. `layout.rotation` adds 0, 90, 180 or 270 degrees clockwise to the content before fitting.
- Set `layout.width` or `layout.height` in mm to limit the fitted size. The page keeps its aspect ratio. `layout.scale` is 1–100 percent of that fit, default 100.
- Set `layout.horizontal` to `left`, `center` or `right` and `layout.vertical` to `top`, `center` or `bottom`. Both default to `center`.
- Use signed millimetres for `layout.offsetX` and `layout.offsetY` after alignment. Positive moves right and down. For example, to place a 90 mm wide image 5 mm from the left and 8 mm from the top, use zero margins and `{"horizontal":"left","vertical":"top","width":90,"offsetX":5,"offsetY":8}` if it fits.
- The same settings apply to every selected page. `layout_out_of_bounds` means no job was queued. Check offsets and scale with the user before changing requested dimensions. Paper margins and blank space within a source PDF affect where visible ink starts.

## Track the outcome

Save the returned `id` and report submission with the destination.

- If the response is lost and you sent `requestId` to `print_files`, call `list_print_jobs` with `{"requestId":"<original UUID>"}` using the original MCP key. If found, use `jobs[0].id` and report its state, including cancellation or failure. An empty result may mean submission is still in progress. Retry only with the same key, request ID, file keys, printer and settings. A fresh request ID can print twice.
- For `submission_conflict`, look up the original request ID and clarify what the user wants before starting a separate job.
- Without a request ID, call `list_print_jobs` with `{}` or `{"printer":"Front desk","limit":10}`. Compare destination, time, pages, copies and state. Ask the user to resolve ambiguity before cancellation or another submission. Never automatically retry an unkeyed submission.

- Use `get_print_progress` with `{"id":"<job id>"}`. Report `state` and the number of jobs `ahead`. Only `completed` confirms success. For `review`, have an administrator check the output before deciding whether to requeue.
- On a cancellation request, call `cancel_print` with the same ID. Only `queued` and `leased` can be stopped. Report cancellation only when `cancelled` is true. Otherwise report the returned state.
- On `isError`, read the error code and recovery text. For `printer_required`, obtain the user's choice before continuing. For `file_missing`, check ownership and expiry, then upload any missing source again.
