// The coordinator owns the existing CUA grant, action approvals, cycle and
// provider lease. This adapter never starts a cycle, searches for a window or
// selects an application. A non-strict worker can only return a read-only view.
import { randomUUID } from 'node:crypto'

const positive = n => Number.isSafeInteger(n) && n > 0 && n <= 0x7fffffff
const text = s => typeof s === 'string' && !!s.trim() && !s.includes('\0')
const identity = v => text(v) || (Number.isSafeInteger(v) && v >= 0) || (!!v && typeof v === 'object')
const own = (v, key) => Object.hasOwn(v, key)
const unsupported = 'BACKGROUND_UNSUPPORTED'
const expired = 'TARGET_NOT_OBSERVED'
const denied = 'CUA_NOT_AUTHORIZED'
const desktopName = /^DshIsolatedTest-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const isolated = 'isolated-noninput'
const formRoles = new Set(['Window', 'Text', 'Edit', 'Button', 'RadioButton'])
const systemButton = /^(?:close|minimize|maximize|restore(?:down)?|systemmenu|contexthelp|关闭|最小化|最大化|还原|系统菜单|關閉|最小化視窗|最大化視窗|還原)$/i

function applicationControl (row) {
  if (!formRoles.has(row.role)) return false
  if (row.role === 'Button' || row.role === 'RadioButton') {
    // A title bar can supply actionable Button nodes, even for an ordinary
    // borderless-looking form. Accept only actual standard child control classes.
    if (!text(row.className) || !/^(?:button|windowsforms10\.button\..+)$/i.test(row.className)) return false
    if ([row.automationId, row.name].some(s => text(s) && systemButton.test(s.replace(/[\s&_-]/g, '')))) return false
  }
  return row.role !== 'Edit' || (text(row.className) && /^(?:edit|windowsforms10\.edit\..+)$/i.test(row.className))
}
function require (condition, code = denied) {
  if (!condition) throw Object.assign(Error(code + ': no input sent. Stop and check the current window grant.'),
    { code, outcome: 'not-dispatched' })
}

function request (params, write) {
  require(params && [Object.prototype, null].includes(Object.getPrototypeOf(params)))
  const keys = write ? ['appHandle', 'windowId', 'target', 'action', 'value'] : ['appHandle', 'windowId']
  require(Reflect.ownKeys(params).every(k => keys.includes(k) && own(Object.getOwnPropertyDescriptor(params, k), 'value')))
  const { appHandle, windowId } = params
  require(own(params, 'appHandle') && own(params, 'windowId') && text(appHandle) &&
    (positive(windowId) || (typeof windowId === 'string' && positive(Number(windowId)) && String(Number(windowId)) === windowId)))
  if (!write) return Object.freeze({ appHandle, windowId, action: 'read' })
  const { action, target, value } = params
  require(own(params, 'action') && own(params, 'target') && text(target) && ['setValue', 'select', 'invoke'].includes(action))
  require(action === 'setValue' ? own(params, 'value') && typeof value === 'string' && !value.includes('\0') : !own(params, 'value'))
  return Object.freeze({ appHandle, windowId, action, target, ...(action === 'setValue' && { value }) })
}

// All identity and state come from the trusted coordinator and live core.
// Never accept grants, PID, native target tokens or cooperative state from a tool.
function bind (cu, authorize, exec, scope) {
  const grant = authorize(exec, scope)
  const gen = cu.workerGeneration
  const state = cu.cooperation
  require(grant?.authorized === true && grant.provider === 'dsh-cua' && grant.appHandle === scope.appHandle &&
    grant.hwnd === Number(scope.windowId) && positive(grant.pid) &&
    identity(grant.session) && identity(grant.turn) && identity(grant.cycleId))
  require(cu.ready === true && !cu.disposed && !cu.stopped && !cu.exited && !cu.retirement && !cu.dryRun &&
    !cu.workerStateInvalid && !cu.secureDesktop && text(gen) && cu.runtime?.verified === true &&
    cu.runtime.workerGeneration === gen && state?.workerGeneration === gen && state.active === false &&
    state.valid !== false && Number.isSafeInteger(state.inputEpoch) && state.inputEpoch >= 0, unsupported)
  const strict = cu.strictCycle === true && cu.runtime.strictCycle === true && cu.runtime.backgroundOnly === true
  if (cu.strictWindowControls) require(strict && cu.runtime.strictWindowControls === true &&
    typeof grant.binding === 'string' && /^[0-9a-f]{32}$/.test(grant.binding), unsupported)
  const isolation = cu.isolatedNonInput
  if (isolation || cu.runtime.isolatedNonInput) {
    const targets = isolation?.targets
    require(strict && cu.runtime.isolatedNonInput === true && text(isolation?.desktop) &&
      desktopName.test(isolation.desktop) && Array.isArray(targets) && targets.length === 1 &&
      targets[0]?.hwnd === String(grant.hwnd) && targets[0].pid === grant.pid, unsupported)
  }
  return { session: grant.session, turn: grant.turn, cycleId: grant.cycleId, appHandle: grant.appHandle,
    hwnd: grant.hwnd, pid: grant.pid, native: grant.binding, gen, epoch: state.inputEpoch, revision: state.revision,
    strict, radio: strict && cu.runtime.backgroundRadioSelect === true, desktop: isolation?.desktop }
}

const same = (a, b) => a && Object.keys(a).every(k => a[k] === b[k])
const unique = (rows, row, field) => text(row[field]) && !rows.some(other => other !== row && other[field] === row[field])
const buttonKeys = (binding, row) => ['automationId', 'runtimeId'].map(k =>
  JSON.stringify([binding.hwnd, binding.pid, k, row[k]]))

// Summarize only a complete set of already exposed choices. The worker clips
// names to 160 UTF-16 units without a flag, so even an exact 160 is ambiguous.
function radioSummary (rows, elements) {
  const choices = elements.filter(item => item.role === 'RadioButton')
  if (choices.length < 2 || choices.length > 12) return
  const radios = rows.filter(row => row.role === 'RadioButton')
  if (choices.length !== radios.length) return
  const labels = new Set(), result = []
  for (const [i, item] of choices.entries()) {
    const row = radios[i], {id, name:label, isSelected:selected} = item
    if (row.isOffscreen !== false || row.truncated || row.nameTruncated ||
        !unique(rows,row,'automationId') || id.length > 128 || !text(label) || label.length >= 160 ||
        labels.has(label) || typeof selected !== 'boolean') return
    labels.add(label)
    result.push({ id, label, selected })
  }
  return result
}

function project (data, scope, binding, state) {
  const { hwnd, pid, strict, radio } = binding
  const rows = data?.flat
  const budget = data?.budget
  if (binding.native) require(data?.binding === binding.native &&
    data.foreground === (binding.desktop ? isolated : 'background-sampled'), unsupported)
  require(binding.desktop ? data?.foreground === isolated : data?.foreground !== isolated, unsupported)
  require(data?.hwnd === hwnd && data.pid === pid && data.truncated === false &&
    data.hasUnreadableElements === false && Array.isArray(rows) && rows.length > 0 && rows.length <= 80 &&
    data.count === rows.length && Array.isArray(budget?.truncatedReasons) && !budget.truncatedReasons.length &&
    budget.unreadableNodes === 0 && budget.incompleteChildLists === 0 &&
    rows.every(row => row?.pid === pid && text(row.role)), 'UIA_INCOMPLETE')
  const targets = new Map()
  const elements = []
  for (const row of rows) {
    if (!applicationControl(row) || row.isOffscreen === true || row.isPassword === true || row.valueStatus === 'protected-or-unknown' ||
        (row.role === 'Edit' && row.isPassword !== false)) continue
    const item = { role: row.role, name: typeof row.name === 'string' ? row.name : '' }
    if (text(row.automationId)) item.id = row.automationId
    if (row.isPassword === false && typeof row.value === 'string') item.value = row.value
    if (row.role === 'RadioButton' && typeof row.isSelected === 'boolean') item.isSelected = row.isSelected
    elements.push(item)
    if (!strict || state.blocked || row.isOffscreen !== false || row.targetUnavailable || !unique(rows, row, 'target') ||
        !unique(rows, row, 'runtimeId') || !unique(rows, row, 'automationId')) continue
    let action
    if (row.role === 'Edit' && row.isPassword === false) action = 'setValue'
    else if (row.role === 'RadioButton' && radio && typeof row.isSelected === 'boolean') action = 'select'
    else if (row.role === 'Button' && !buttonKeys(binding, row).some(k => state.invoked.has(k))) action = 'invoke'
    if (!action) continue
    item.actions = [action]
    // Mint fresh aliases on every observation, even if the native target survives.
    item.target = randomUUID()
    targets.set(item.target, { action, row: { ...row } })
  }
  const radioRows = radioSummary(rows, elements)
  return { targets, rows, view: { appHandle: scope.appHandle, windowId: scope.windowId,
    hwnd, pid, ...(binding.desktop && { foreground: isolated }),
    readOnly: !targets.size, count: elements.length, elements, ...(radioRows && { radioRows }) } }
}

// authorize(exec, {appHandle,windowId,action,target?,value?}) synchronously
// revalidates the actual session, approved action and live window binding.
// Keep one adapter for the coordinator lifetime. The caller serializes this
// with its other desktop operations and invalidates on a handoff or release.
export function createWindowControls ({ cu, authorize }) {
  require(cu && typeof authorize === 'function')
  const turns = new WeakMap()
  let current, busy = false, revision = 0
  function invalidate () { current = undefined; revision++ }

  async function run (exec, params, write) {
    require(!busy, 'CUA_BUSY')
    const owner = exec?.agent, signal = exec?.signal
    require(owner && typeof owner === 'object' && signal?.aborted === false)
    const scope = request(params, write)
    const previous = current
    invalidate()
    const start = revision
    busy = true
    let attempted = false, returned = false, state
    try {
      const outer = cu.inputContext?.getStore?.()
      require(!outer?.passive && !outer?.internalCleanup)
      const binding = bind(cu, authorize, exec, scope)
      const { session, turn, cycleId, hwnd, pid, strict } = binding
      const check = (operation = scope) => {
        outer?.assertOwnership?.()
        require(exec.agent === owner && exec.signal === signal && !signal.aborted && revision === start &&
          same(binding, bind(cu, authorize, exec, operation)))
      }
      check()
      state = turns.get(owner)
      if (!state || state.session !== session || state.turn !== turn) {
        state = { session, turn, invoked: new Set(), blocked: false }
        turns.set(owner, state)
      }
      const readScope = write ? request({ appHandle: scope.appHandle, windowId: scope.windowId }, false) : scope
      const read = async () => {
        const validate = () => check(readScope)
        validate()
        const data = await cu.call('uia', { hwnd, expectPid: pid, ...(binding.native && {binding:binding.native}), query: true, targets: strict && !state.blocked,
          depth: 6, maxNodes: 120, limit: 80, budgetMs: 1200 }, undefined, true, validate)
        validate()
        return project(data, scope, binding, state)
      }
      if (!write) {
        const observation = await read()
        current = { owner, binding, targets: observation.targets }
        return observation.view
      }

      require(strict && typeof cu.uiaAct === 'function' && outer?.cycleId === cycleId &&
        typeof outer.assertOwnership === 'function' && typeof cu.withInputContext === 'function', unsupported)
      require(!state.blocked && previous?.owner === owner && same(previous.binding, binding), expired)
      const match = previous.targets.get(scope.target)
      require(match && match.action === scope.action, expired)
      const { row } = match
      const { action, value } = scope
      if (action === 'invoke') {
        const keys = buttonKeys(binding, row)
        require(keys.every(k => !state.invoked.has(k)), 'BACKGROUND_ALREADY_SUBMITTED')
        for (const key of keys) state.invoked.add(key)
      }
      check(readScope)
      const receipt = await cu.withInputContext({ ...outer, signal, assertOwnership: () => check() }, async () => {
        check()
        attempted = true
        return cu.uiaAct({ hwnd, target: row.target, action, requireUnique: true, backgroundOnly: true,
          ...((binding.desktop || binding.native) && { expectPid: pid }),
          ...(binding.native && {binding:binding.native}),
          ...(action === 'setValue' && { value }) })
      })
      returned = true
      check()
      require((!binding.native || receipt?.binding === binding.native) && receipt?.action === action && !receipt.dryRun && receipt.backgroundOnly === true &&
        receipt.actionHwnd === hwnd && receipt.actionPid === pid &&
        receipt.foreground === (binding.desktop ? isolated : 'background-sampled') &&
        receipt.resolution?.target === row.target && receipt.resolution.rebound === false &&
        receipt.resolution.mode === 'runtime-id' && !receipt.error && !receipt.outcome)
      const observed = await read()
      const hits = observed.rows.filter(r => r.runtimeId === row.runtimeId)
      const after = hits[0]
      require(hits.length === 1 && after.role === row.role && after.automationId === row.automationId &&
        after.className === row.className && applicationControl(after) && after.isOffscreen === false &&
        unique(observed.rows, after, 'automationId'))
      if (action === 'setValue') require(after.isPassword === false && after.value === value)
      if (action === 'select') require(receipt.isSelected === true && receipt.changed === !row.isSelected && after.isSelected === true)
      current = { owner, binding, targets: observed.targets }
      return { action, foreground: receipt.foreground, outcome: action === 'invoke' ? 'submitted' : 'verified',
        readback: observed.view }
    } catch (error) {
      if (!attempted) throw error
      state.blocked = true
      if (!returned && error?.outcome === 'not-dispatched') throw error
      throw Object.assign(Error('BACKGROUND_UNCONFIRMED: stop input. Read back only and never replay.'),
        { code: 'BACKGROUND_UNCONFIRMED', outcome: 'unconfirmed' })
    } finally {
      busy = false
    }
  }
  return Object.freeze({ read: (exec, params) => run(exec, params, false),
    act: (exec, params) => run(exec, params, true), invalidate })
}
