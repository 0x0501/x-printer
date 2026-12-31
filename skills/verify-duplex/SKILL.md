---
name: verify-duplex
description: Check X Printer managed duplex after changes to selection, PDFs, FIFO, confirmation, retry or station receipts.
---

# Verify managed duplex

From the repository root run `./verification/duplex/run.ps1` in PowerShell with TLC 2.19 on PATH as tlc.cmd, Java 17 and Bun 1.5.0. Run the installed /statechart skill on both models to read every result, including failures. Map ManualDuplex to view.mjs and SheetPlan to sheets.mjs. Keep output in a fresh scratch directory. The [model notes](../../verification/duplex/README.md) include bounds, implementation mapping and real end-to-end tests.

The station must receive a simplex PDF for one side only. After successful fronts, only the observed job's explicit reload can release its backs. The second side must use a new execution generation. A stale receipt cannot cause another handoff. The other jobs on that queue stay behind it. A single selected page has no back. Check odd and even membership before pairing and insert a blank back at the end of each odd copy before reversing the stack.

- Review changes in `packages/shared/domain.ts` pageNumbers, `apps/api/src/print-files.ts` selectPages, `duplex.ts` planSheets/passPdfs and `submission.ts` enqueue against SheetPlan and `apps/api/tests/duplex.test.ts`.
- Review `apps/api/src/queue.ts` claim, advance, transition, confirmReload, lockOwned, resolveReview and applyDecision against ManualDuplex. Check the schema, storage references, REST, browser and MCP callers, `apps/native/worker.go` execute and `store_windows.go` submitting with the end-to-end tests.
- Replay the shortest failing path on the real code. If a step cannot happen, fix the model's guard. If it happens, keep the test and fix the product. For intended behavior changes, update the properties, bounds, tests and chart together. Verify the check can fail by bypassing passResult's front barrier or reversing the wrong side in a scratch copy, then rerun the clean check.
- Sync baseline is `3e053b25008312867e41b49ba56d84c5a8a4786b` verified on 2026-12-31. Compare the working tree as well as history. Advance this record only at a commit whose implementation and properties you rechecked. Use /maintain-formal-verification-skill for intervening changes.
