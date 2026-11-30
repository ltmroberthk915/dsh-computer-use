import { isReadbackStep } from './tool-contract.js'
import { COMPACT_FEEDBACK_BYTES } from './compact-feedback.js'

const receiptText = text => text.length > 400 ? text.slice(0, 400) + '…' : text

// The first non-ok step can be an interrupted write, a refusal, or the first
// step skipped after a control action. Only the worker knows its outcome.
function summarizeBatchActions (actions) {
  const summary = { total: actions.length, returnedOk: 0, notDispatched: 0 }
  for (const [index, action] of actions.entries()) {
    const result = action.result
    const outcome = action.outcome ?? result?.outcome
    if (outcome === 'not-dispatched') summary.notDispatched++
    if (action.ok) summary.returnedOk++
    else if (!summary.firstNonOk) {
      const item = { index, tool: typeof action.tool === 'string' ? receiptText(action.tool) : '' }
      if (typeof outcome === 'string') item.outcome = receiptText(outcome)
      const code = action.code ?? result?.code
      if (typeof code === 'string') item.code = receiptText(code)
      const reason = action.error || action.message || result?.reason
      if (typeof reason === 'string') item.reason = receiptText(reason)
      summary.firstNonOk = item
    }
    // Pixel warnings and unsuccessful waits can accompany an ok tool return.
    // Keep them visible even if every input was dispatched successfully.
    if (!result) continue
    for (const key of ['warning', 'verificationAvailable', 'idle', 'stable', 'changed', 'settled']) {
      if (key === 'warning' ? !result.warning : result[key] !== false) continue
      const signals = summary.signals ??= {}
      const signal = signals[key] ??= { firstIndex: index, count: 0,
        value: key === 'warning' ? receiptText(String(result.warning)) : false }
      signal.count++
    }
  }
  return summary
}

// A completed DSH batch already has its checkpoint. Preparing the receipt can
// only retain existing results or present them inline. It never runs a step.
export function prepareBatchReceipt (batch, args, retainActions) {
  const { observation, ...receipt } = batch
  if (args.receipt !== 'summary' && JSON.stringify(receipt, null, 1).length <= 30_000) return batch

  // A compact rendering must have a way back to every original action.
  // Use the existing per-Agent memory cache. Receipts can contain clipboard
  // and question readbacks, so do not opt them into a disk archive.
  const actionSummary = summarizeBatchActions(batch.actions)
  let actionsSnapshot
  try {
    actionsSnapshot = retainActions(batch.actions)
  } catch { /* cache failure after dispatch still returns the complete receipt */ }
  if (!actionsSnapshot) return { ...batch, actionSummary, receiptFallback: 'full-inline' }
  const last = batch.actions.at(-1)
  if (last?.ok && last.tool !== 'computer_shot' && (isReadbackStep(args.actions.at(-1)) || last.tool === 'computer_ask')) {
    actionSummary.readbackIndex = batch.actions.length - 1
    if (Buffer.byteLength(JSON.stringify(last)) <= COMPACT_FEEDBACK_BYTES) actionSummary.readback = last
  }
  const value = { ...batch, actionSummary, actionsSnapshot }
  if (args.receipt === 'summary') delete value.actions
  // Existing structured callers keep the full array unless they requested
  // a summary. The model-facing renderer pages an oversized receipt.
  return value
}
