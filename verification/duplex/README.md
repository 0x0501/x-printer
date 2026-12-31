# Managed duplex verification

A premature back pass prints on unused paper. A stale receipt or an unguarded retry can send the same sheets twice. The two TLA+ models separate the order of events from the order of pages. Run the models and implementation checks from the repository root with Java 17, TLC 2.19 installed as `tlc.cmd` on PATH and Bun 1.5.0.

```powershell
./verification/duplex/run.ps1
```

## Queue protocol

[Model](ManualDuplex.tla) · [Bounds](ManualDuplex.cfg) · [Mermaid](chart.mmd)

```mermaid
---
title: "X Printer managed duplex"
---
stateDiagram-v2
  s0: Queued fronts
  s1: Stopped
  s2: Printing fronts
  s3: Check output fronts
  s4: Reload paper
  s5: Queued backs
  s6: Printing backs
  s7: Check output backs
  s8: Both sides complete
  [*] --> s0
  s0 --> s1: cancel or failure
  s0 --> s2: station takes job
  s2 --> s1: cancel or failure
  s2 --> s0: nothing sent
  s2 --> s3: output uncertain
  s3 --> s1: cancel or failure
  s3 --> s4: operator confirms output or station confirms
  s3 --> s0: operator retries this side
  s4 --> s1: cancel or failure
  s4 --> s5: user confirms reload
  s2 --> s4: station confirms
  s5 --> s1: cancel or failure
  s5 --> s6: station takes job
  s6 --> s1: cancel or failure
  s6 --> s5: nothing sent
  s6 --> s7: output uncertain
  s7 --> s1: cancel or failure
  s7 --> s8: operator confirms output or station confirms
  s7 --> s5: operator retries this side
  s6 --> s8: station confirms
```

One managed job, a competing job at the same printer, up to three claims, and two copies of three pages with reverse feed. TLC reached **451 distinct states** at depth 18 with no invariant violations or deadlocks. Claiming, approving, reserving the Windows handoff, acknowledging, reviewing, confirming and cancelling are separate actions. A receipt may arrive late during review. The operator can retry the current side or attest that it printed. Both kinds of successful front completion wait for reload. The model checks one confirmation, front-before-back ordering, no early completion, printer reservation, unique handoff per generation and the simplex payload.

| Implementation | Model |
| --- | --- |
| `apps/api/src/queue.ts` claim, advance, report and reap | Claim, Approve, Retry, Uncertain, Receipt, OtherClaim |
| Same file, confirmReload, resolveReview, resolve, decisionResult and applyDecision | Reload, Requeue, MarkPrinted, EndJob |
| `apps/native/worker.go` execute and `store_windows.go` submitting | Handoff |
| `apps/api/src/submission.ts` enqueue and `queue.ts` claim | Immutable pass references, selected payload and generation |

The graph groups leased, approved and submitted into printing. It combines failure with cancellation. It omits 496 steps that keep the same visible state, including reservation and release of the next job. Stale and unauthorized requests, restarts, disconnections and dismissed prompts are assumed to have no effect. The implementation checks exercise these boundaries separately. The model assumes a serialized row decision and one durable station journal. It abstracts retry budgets and lease timing. It proves no eventual completion under outages or absent user input.

## Sheet order

[Model](SheetPlan.tla) · [Bounds](SheetPlan.cfg) · [Mermaid](sheets.mmd)

```mermaid
---
title: "Page selection and sheet order"
---
stateDiagram-v2
  s0: Merged range
  s1: Reject empty selection
  s2: Pair selected pages
  s3: One side only
  s4: Two simplex PDFs
  [*] --> s0
  s0 --> s2: multiple matching pages
  s0 --> s3: one matching page
  s0 --> s1: no matching pages
  s2 --> s4: pad each copy and apply feed order
```

TLC reached **384 distinct states** with no invariant violations or deadlocks. Inputs are every nonempty prefix of two six-page sequences, one continuous and one sparse, all three parity filters, one or two copies and both feed orders. The graph folds 144 terminal self-loops. Selection must preserve exactly the requested page identities in ascending order. The sheet invariant reassembles every copy in physical order and checks each trailing blank. The station limit is 200 pages per PDF. Managed jobs expand copies in the PDF, so the limit is 200 sheets.

| Implementation | Model |
| --- | --- |
| `packages/shared/domain.ts` pageNumbers, `apps/api/src/print-files.ts` selectPages | Select, CorrectSelection |
| `apps/api/src/duplex.ts` planSheets and passPdfs | Split, Paired |
| `apps/api/src/submission.ts` enqueue | NoSpuriousReload |

The Bun checks call the actual planner for every 2–200 page count and 1–99 copy count within the 500-page job limit, including both feed orders and cases exceeding 200 sheets. They inspect saved PDFs, test one-page and empty selections, and exercise the real receipt and decision functions. The models cover logical identifiers and serialized transitions. PDF rendering, SQL isolation, authentication, real device status, paper orientation and skipped blank pages require independent checks.

## Reproduction

For charts, use /statechart with the two view modules and a new output folder for each run. Set `TLA2TOOLS` to the local TLC jar if needed. When running from the repository root with the Windows skill installed, regenerate both graphs into fresh temporary folders.

```powershell
$tool = Join-Path $HOME ".agents/skills/statechart/scripts/statechart.ts"
foreach ($name in "ManualDuplex", "SheetPlan") {
    $view = if ($name -eq "ManualDuplex") { "view" } else { "sheets" }
    $out = Join-Path $env:TEMP ("duplex-" + [guid]::NewGuid())
    node --disable-warning=ExperimentalWarning $tool "verification/duplex/$name.tla" --view "verification/duplex/$view.mjs" --out $out
}
```

Use the repository's local development PostgreSQL and RustFS with a Web build on Windows. The native test creates a temporary Microsoft Print to PDF queue. The simulator test restarts the server while waiting for reload. Both read back the output pixels, check two different PDF receipts, protect live files, verify cleanup and submit separate odd-only and even-only jobs.

```powershell
bun run build
bun run e2e --native --duplex
bun run e2e --duplex
bun run e2e --external
bun run e2e --edge --access
```

The external tests include two competing jobs, ten simultaneous confirmations, wrong credentials, stale receipts, explicit review, retry of the back only, cancellation and MCP form acceptance or dismissal. A real tray still needs a marked test stack for feed direction, face and blank-sheet behavior.

## Sensitivity checks

In scratch models, completing the job on the first receipt broke NoEarlyCompletion. The shortest path was claim → uncertain output → operator confirms fronts → premature completion. Ignoring reverse feed broke Paired after selection and splitting. Scratch edits of the production functions also failed the Bun checks for premature completion, incorrect back order and reuse of an execution generation. All scratch changes were discarded.
