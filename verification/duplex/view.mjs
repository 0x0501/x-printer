export const title = "X Printer managed duplex"
export const state = v => {
  if (v.state === "completed") return "Both sides complete"
  if (v.state === "cancelled" || v.state === "failed") return "Stopped"
  if (v.state === "awaiting_reload") return "Reload paper"
  const phase = v.state === "review" ? "Check output" : v.state === "queued" ? "Queued" : "Printing"
  return phase + (v.side === "front" ? " fronts" : " backs")
}
export const step = action => ({
  Claim: "station takes job", Approve: "approve", Handoff: "send to Windows",
  Retry: "nothing sent", Uncertain: "output uncertain", Receipt: "station confirms",
  MarkPrinted: "operator confirms output", Reload: "user confirms reload",
  Requeue: "operator retries this side", EndJob: "cancel or failure",
  OtherClaim: "next job starts", Stop: "end"
})[action]
