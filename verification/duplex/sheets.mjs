export const title = "Page selection and sheet order"
export const state = v => ({
  input: "Merged range", empty: "Reject empty selection", single: "One side only",
  selected: "Pair selected pages", ready: "Two simplex PDFs"
})[v.phase]
export const step = (action, from, to) => action === "Select" ? ({
  empty: "no matching pages", single: "one matching page", selected: "multiple matching pages"
})[to.phase] : action === "Split" ? "pad each copy and apply feed order" : "end"
