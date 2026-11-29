// lib/browser/policy.js — the approval decision for the browser tools.
//
// THE CONTRACT IS THE SHARED ONE, AND THAT IS ENFORCED BY DELEGATION, NOT BY A COPY.
//
// A first version of this file re-implemented the mode switch, and an independent acceptance run
// caught the predictable consequence: for an unanswerable ask (`approvalPolicy:"never"`, full
// access) `standard` settled as `allow` while the desktop gate settles it as `deny`. Two switches
// that must agree will eventually disagree, so this file no longer owns a switch at all. A browser
// actuation is classified by asking lib/policy.js with the DESKTOP ANALOGUE of that action:
//
//   * an ordinary actuation (`act`, `open`, `find`) asks `policyDecision('computer_click')` — a
//     normal desktop click — so read-only/standard/autonomous/unrestricted and the whole
//     applyApprovalChannel settlement (full-access standing grant, standard refusing, delegated
//     children never inheriting) are inherited verbatim;
//   * a HIGH-RISK step (upload/drop, which DISCLOSES a local file to a website) asks
//     `policyDecision('computer_type', {allowPassword:true})` — the desktop profile of "always
//     asks", even in autonomous — and inherits that settlement too.
//
// The mode text the caller sees is still browser-specific, so the refusal names the page operation
// rather than a click the model never asked for.
//
// OBSERVATION IS NOT ACTUATION. A batch made only of `wait` and `extract` reads the page without
// changing it, so read-only mode must allow it — the same rule the desktop side applies to
// observation tools. A batch that mixes in one write stays an actuation.

import { applyApprovalChannel, policyDecision } from '../policy.js'

export const BROWSER_READ_TOOLS = new Set([
  'computer_browser_read',
  'computer_browser_capture',
])

export const BROWSER_ACT_TOOLS = new Set([
  'computer_browser_act',
  'computer_browser_open',
  'computer_browser_find',
])

/** Steps that only READ: they issue no input and change no document. */
export const OBSERVATION_STEPS = new Set(['wait', 'extract'])

export const BROWSER_DISCLOSURE_NOTE = 'this step discloses a local file to a website (upload/drop) — ' +
  'normally requires human approval'

/** Which step in a batch makes it high risk, named so a refusal points at it. */
export function batchRisk (steps) {
  const list = Array.isArray(steps) ? steps : []
  for (let index = 0; index < list.length; index++) {
    const step = list[index]
    if (!step) continue
    if (step.op === 'upload' || (step.op === 'drop' && Array.isArray(step.files) && step.files.length)) {
      return { index, op: step.op, note: BROWSER_DISCLOSURE_NOTE }
    }
  }
  return null
}

/** Is this batch pure observation (no input, no navigation, no disclosure)? */
export function isObservationBatch (steps) {
  const list = Array.isArray(steps) ? steps : []
  return list.length > 0 && list.every(step => step && OBSERVATION_STEPS.has(String(step.op || '')))
}

/** A one-line description of a batch for the approval card and the gate log. */
export function batchSummary (steps) {
  const list = Array.isArray(steps) ? steps : []
  const ops = list.map(step => String(step?.op || '?')).join(' → ')
  const navigate = list.find(step => step?.op === 'navigate' && step.value)
  return `${ops}${navigate ? ` [navigate=${String(navigate.value).slice(0, 120)}]` : ''}`.slice(0, 240)
}

/** The desktop action whose approval profile this browser operation shares. */
function analogue (_risk) {
  // Kept as documentation of the delegation below; the switch itself lives in lib/policy.js.
  return null
}

/**
 * @param {string} name tool name
 * @param {object} args tool arguments
 * @param {'read-only'|'standard'|'autonomous'|'unrestricted'} mode
 * @param {object} [approvalEnv] from lib/approval-env.js
 * @returns {{kind:'allow'|'deny'|'ask', reason?:string}}
 */
export function browserPolicyDecision (name, args, mode, approvalEnv) {
  const a = args || {}
  if (BROWSER_READ_TOOLS.has(name)) return { kind: 'allow' }
  if (!BROWSER_ACT_TOOLS.has(name)) return { kind: 'deny', reason: `unknown browser tool: ${name}` }

  const suffix = name === 'computer_browser_act' ? ` [${batchSummary(a.steps)}]`
    : name === 'computer_browser_open' ? ` [url=${String(a.url || '').slice(0, 120)}]`
      : name === 'computer_browser_find' ? ` [query=${String(a.query || '').slice(0, 80)}]`
        : ''

  // A pure wait/extract batch changes nothing, so it follows the OBSERVATION rule and is allowed
  // even in read-only mode. This is the desktop side's own distinction (a batch drives only when
  // something inside it drives), applied to the browser's step vocabulary.
  if (name === 'computer_browser_act' && isObservationBatch(a.steps)) {
    return { kind: 'allow', reason: 'observation-only batch (wait/extract): reads the page, changes nothing' }
  }

  const risk = name === 'computer_browser_act' ? batchRisk(a.steps) : null
  // DELEGATED to the shared classifier: same switch, same applyApprovalChannel settlement.
  const shared = risk
    ? policyDecision('computer_type', { text: 'x', allowPassword: true }, mode, approvalEnv)
    : policyDecision('computer_click', {}, mode, approvalEnv)

  if (shared.kind === 'allow') return shared.reason ? { kind: 'allow', reason: shared.reason } : { kind: 'allow' }

  // Re-label with the browser operation so the human/model reads WHAT was refused, while KEEPING
  // the shared verdict's settlement text verbatim (it names the approval channel and who was not
  // asked). The settlement is whatever follows the classifying clause in the shared reason, so this
  // never re-words a decision it did not make.
  const browserReason = risk
    ? `${risk.note}${suffix} [action[${risk.index}] ${risk.op}]`
    : `browser action ${name}${suffix}`
  const sharedReason = String(shared.reason || '')
  const settlement = sharedReason.includes('; ')
    ? sharedReason.slice(sharedReason.indexOf('; ') + 2).trim()
    : ''
  if (shared.kind === 'deny') {
    if (mode === 'read-only' && !risk) {
      return { kind: 'deny', reason: `automationMode=read-only: ${browserReason} changes the browser or widens access; read the page or run a wait/extract batch instead` }
    }
    return { kind: 'deny', reason: settlement ? `${browserReason}; ${settlement}` : browserReason }
  }
  return { kind: 'ask', reason: settlement ? `${browserReason}; ${settlement}` : browserReason }
}

/** Re-export so callers that already import this module need one fewer path. */
export { applyApprovalChannel }
