---
name: x-printer
description: Use X Printer MCP to find printers, print PDFs or images, recover a lost submission, check the latest print status, diagnose blocked queues, cancel pending jobs and ask the user how to resolve a job awaiting review.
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

Track every job you submit by default. Save the `id` from `print_files` and immediately call `get_print_progress` with `{"id":"<job id>"}`. Do the same after recovering a submission or requeuing a job. Fetch fresh progress whenever the user asks for an update. Only `completed` confirms success.

- While `queued`, `leased` or `printing`, check every 5 seconds. Increase the interval up to 30 seconds if progress is unchanged. Report state changes and blockers. If tracking is interrupted, give the user the destination, ID and last observed state.
- For `queued`, report `ahead` and `waitMinutes`. Check both `printerProblem` and `blockedByReview`. The latter means an earlier job needs review. Explain the delay and leave the waiting job alone. If you cannot identify the earlier job under this key, ask the operator to check it.
- At `review`, pause polling and request a decision as described below. Stop on `completed`, `cancelled` or `failed`. Report the outcome with the destination and ID. Use `events` to explain what happened.
- For a cancellation request on a `queued` or `leased` job, call `cancel_print` with the same ID. Report cancellation only when `cancelled` is true. Otherwise check progress again.

## Resolve a job awaiting review

1. Use the original MCP key with current printer access. Check `get_print_progress` for `state: "review"` and the latest `attempt`. Explain the job ID, destination, latest event and any printer problem. If `resolve_print_job` is unavailable, ask an administrator to check the output.
2. Ask the user to check the Windows queue and output tray. Use `mark_printed` if all copies printed, `cancel` to close the job in X Printer, or `requeue` to print the whole job again only if nothing printed and nothing is pending. Pages already sent to Windows can still print after cancellation.
3. To request a decision, call `resolve_print_job` with `{"id":"<job id>","attempt":1}`, substituting the observed attempt. Omit `action` for a client form. On `review_required` or if the server requires `action`, ask in chat. If the user is unsure, dismisses the form or you receive `review_unconfirmed`, stop and leave the job in review.
4. If the user explicitly chose an action in chat for this attempt, pass it directly, for example `{"id":"<job id>","attempt":1,"action":"mark_printed"}`. A completed form already submits the decision.
5. After a decision, a lost response or `stale`, call `get_print_progress` again and report the latest state. A new attempt needs a fresh decision. Never use `print_files` to resolve a review.

## Recover a submission

- If the response is lost and you sent `requestId` to `print_files`, call `list_print_jobs` with `{"requestId":"<original UUID>"}` using the original MCP key. If found, pass `jobs[0].id` to `get_print_progress`. An empty result may mean submission is still in progress. Retry only with the same key, request ID, file keys, printer and settings. A fresh request ID can print twice.
- For `submission_conflict`, look up the original request ID and clarify what the user wants before starting a separate job.
- Without a request ID, call `list_print_jobs` with `{}` or `{"printer":"Front desk","limit":10}`. Compare destination, time, pages, copies and state. Ask the user to resolve ambiguity before cancellation or another submission. Never automatically retry an unkeyed submission.
- On `isError`, read the error code and recovery text. For `printer_required`, obtain the user's choice before continuing. For `file_missing`, check ownership and expiry, then upload any missing source again.
