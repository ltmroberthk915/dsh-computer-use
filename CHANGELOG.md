# 5.0.1 Preview

Enhanced mode adds `computer_window_read` for a single Chrome or VS Code document selected with `@`. Review the process and window on each approval card. Windows UI Automation can return full field values from visible controls, including text beyond the viewport. Some parts of a document may be unavailable. The tool stops if DSH reports any blocked apps or cannot verify application access. A verified window reference can start a ten-second standby while the model decides what to do. Standby reads no document and grants no access.

增强模式新增 `computer_window_read`，用于只读核对通过 `@` 选中的 Chrome 或 VS Code 文档。每次批准前请核对进程和窗口。Windows UI 自动化可以返回可见控件的完整字段值，可能包括视口外的文字，也可能遗漏部分文档。DSH 存在禁用应用或无法核验应用访问状态时停止。处理已核验的窗口引用时，执行程序可在模型思考期间待命最多 10 秒，期间不读取文档，也不取得访问许可。

Enhanced mode adds `computer_window_controls` for small background WinForms forms. Select the running app through built-in Windows CUA and verify its window first. Each local read or action needs separate one-time approval. On program-only hosts, refresh the same window list and return the confirmation within 30 seconds before dispatch. Only verified edit fields, radio buttons and ordinary buttons support actions. A verified worker may wait up to 10 seconds during discovery without desktop control or input hooks.

增强模式新增 `computer_window_controls`，用于小型后台 WinForms 表单。先通过 DSH 内置 Windows 电脑操作选中运行中的应用并核对窗口。每次本地读取或操作均须单独获得一次性批准。仅有程序入口时，须刷新同一应用的窗口列表，在 30 秒内带确认码完成第二步才会派发。写入限于已核验的编辑框、单选按钮和普通按钮。发现应用时，执行程序可待命最多 10 秒，期间不占用桌面控制权，也不安装输入钩子。

For `computer_window_controls` with `setValue`, optional `sourceWindowId` checks digits copied verbatim from another authorized window most recently read by official `getState`. Pass its ID as a string. Verify the unique source record and each digit separately. The check cannot establish an order match or validate arithmetic. Omit it for calculated values.

增强模式的 `computer_window_controls` 在 `setValue` 时可用 `sourceWindowId` 核对从另一已授权窗口原样抄录的可见数字。传入官方 `getState` 最近读取的源窗口 ID 字符串。请确认源记录唯一并逐位核对。这项检查无法证明订单匹配或计算正确，填写计算结果时省略此参数。

For small groups of radio buttons, an optional `radioRows` view shows IDs, labels and current selection in the original order. The tool omits it if any option is ambiguous.

对于小组单选项，`radioRows` 按原顺序提供标识、标签和选中状态。遇到不完整或无法区分的选项时省略该视图。

# 5.0.0 Preview

An independent community preview of improvements to the built-in DeepSeek Harness Computer Use on Windows. The integration targets DSH Desktop 0.3.0-rc.4 x64. The package, browser extension and MCP server use the numeric version `5.0.0`.

- **Default desktop mode changed.** In `enhanced`, DSH handles app selection, authorization, desktop actions, previews and animation. The extension adds `windows-computer-use-plus`, `computer_checkpoint` for the current agent and `computer_window_ocr` for its latest authorized window screenshot. The local desktop tool set requires a separate `standalone` profile with the official bundle disabled.
- **Background controls.** The template uses `desktopMode: enhanced` and `strictBackground: false`. Enabling strict checks limits system input and explicit activation in enhanced mode. An app can still bring itself forward.
- **Upgrade from 4.0.6.** To reproduce the 5.0 comparison settings, use a separate profile, disable built-in Computer Use, select `desktopMode: standalone` and `strictBackground: true`, and leave `workerExe` empty. Remove the old 4.0.5 `helperPath` override from the test profile. Reload the matching browser extension if needed.
- **Distribution.** Look for `dsh-codex-style-computer-use-5.0.0.tgz` under `v5.0.0` in [GitHub Releases](https://github.com/ltmroberthk915/dsh-computer-use/releases). Verify the checksum before use. For [npm](https://www.npmjs.com/package/dsh-codex-style-computer-use?activeTab=versions), check `next` and `latest` independently. Check the version offered by each market before installing.

5.0.0 Preview 是跟随 DSH 内置电脑操作演进的独立社区前瞻改进版。默认增强模式沿用 DSH 的应用授权和窗口操作，扩展提供操作回执、授权窗口截图 OCR 和可选的后台限制。严格后台默认关闭。4.0.6 用户如需复现 5.0 联测配置，请另建配置，关闭内置电脑操作，显式开启独立模式和严格后台，将 `workerExe` 留空。优先核对 GitHub Releases 的版本和校验值，npm 标签与市场版本以各自显示为准。

[Install and migrate](README.md#install-and-migrate) · [安装与迁移](README.zh.md#安装与迁移)

# 4.0.6

Ship the Windows background-control patch sources and reproducible build instructions for DSH 0.3.0-rc.1. Keep the optional companion separate from the default provider. The existing 4.0.5 companion remains compatible.

# 4.0.5

Sample foreground before and after official window actions, including delayed delivery, and tell the model about a verified focus change. Preserve direct window control and live pointing. Accept a verified first worker start after a fresh observation and clean retirement only when both input epochs remain zero.

# 4.0.4

Keep application selection pending across a host abort before dispatch. Prevent repeat selection and local desktop access in the same turn until the original request succeeds. Keep safety controls available and correlate CUA audit events with the session.

# 4.0.3

Use the current Agent’s backend in both the acknowledgement receipt and the first desktop reminder. Remove the conflicting local-window instructions on the official route.

# 4.0.2

Give the Agent a route-specific guide for the registered Windows CUA entry. Keep the local HWND instructions scoped to specialist operations. Test both official entry points and the community fallback.

# 4.0.1

Pause and exit now cover queued CUA reads and in-flight discovery. Late successful results are discarded after interruption. A diagnostic pause allows observations only for its owner. Paired releases remain available. Added native Windows pause and exit regression tests.

# 4.0.0

Windows DSH now prefers the bundled CUA provider. Each native call passes through the host tool pipeline, application consent and the extension's policy. A shared reservation protects input across backends. Changes to human control or local actions invalidate prior observations. Inspect the active provider with `computer_ctrl` action `backend`. The extension retains the full local tool set, browser bridge and standalone MCP. No provider binaries are copied into the package.

# 3.2.0

Windows helpers start in their own binary directories. Foreground reads bind to the selected HWND and PID. Transient UIA failures preserve readable siblings, invalidate incomplete diffs and report a stale root explicitly. Diffs use UTF-8 size and a 50-change limit. The worker checks recent physical input during preparation and withholds protected or unclassified text values.

# 3.1.3

The native desktop worker now releases its input state and exits automatically when its owning turn ends.

# 3.1.2

The default desktop input limit rises from 60 to 72 actions in a rolling 60-second window. Existing profiles with an explicit `maxActionsPerMinute` keep their configured limit.

# 3.1.1

Long desktop batch receipts now return a paged action summary. Request `receipt:"summary"` for shorter batches. Interrupted actions retain their original recovery checkpoint.

# 3.1.0 — sidebar switch, quiet @ lookups, exact picker instructions

3.1.0 is a small follow-up to 3.0.0: no new tool surface, four corrections found in acceptance.

- **Connection page: the Windows folder picker.** The install step now says the picker lists only
  subfolders — a folder that contains `manifest.json` can still look empty — so picking the whole
  folder is correct, and if the first attempt merely opens the folder, choose it again.
- **`@` lookups stay quiet.** Listing running applications is a passive window read: typing `@` no
  longer lights the native cycle or arms the human monitors, and picking or re-checking an entry does
  not either. A real `computer_*` call still opens the cycle and its indicator.
- **Sidebar icon.** The panel row draws a monochrome `currentColor` pointer glyph that fills the
  host's own 16px icon cell, so its label aligns with neighbouring entries.
- **「设置 → 电脑操控（调试）→ 在侧栏显示浏览器」.** A switch for the sidebar row. Turning it off hides
  the row and turning it on restores it — including when the host has already cancelled the pin, which
  is the case that previously left no way back. The pinned state is the host's own, so it follows that
  state's lifetime rather than being stored twice.
- 用户可核对：连接页说明了 Windows 选择器只列子目录、空目录也正常、必要时再点一次；输入 `@` 查询
  应用不再点亮原生周期；侧栏图标为单色并与其他条目对齐；「在侧栏显示浏览器」开关可在取消固定后恢复。

# 3.0.0 — cited web pages and running applications

3.0.0 promotes the browser and application references validated in 2.4.0-rc.1. Everything accepted there is included unchanged.

- **The web pages you have open.** A page the user cites with `@` (or enables in the sidebar) registers
  `computer_browser_read`, `computer_browser_act`, `computer_browser_open`, `computer_browser_find` and
  `computer_browser_capture`. They read or drive only that cited tab, in its own window, moving no
  window and taking no pointer. `automationMode`, the shared approval chain and the host-page and
  protected-port refusals apply as for the desktop tools.
- **The applications you have open.** The `@` menu can point at a running application's window. The
  pick only inserts a reference, bound to this runtime, the pid, the process start time and the hwnd,
  so a closed window, an exited process or a reused handle is refused instead of reaching another one.
- 用户用 `@` 引用的网页与已打开程序的窗口都可作为本次会话的目标：网页只读写被引用的那个标签页，
  不移动窗口、不占用鼠标；应用引用绑定本次运行与窗口身份，消失或替换后拒绝执行。

# 2.3.5 — Host debug session permissions

The host debug settings page now reports permissions for the selected conversation, including after switching chats or saving the debug switch. A missing session is reported as unknown. Fixes #5 via #6.

# 2.3.4 — Precise control actions and caret placement

Windows Computer Use 2.3.4 adds two improvements for DeepSeek Harness.

- Discover actions per Windows control. Scroll either axis to an exact percentage, switch views, or bring a virtualized item into view.
- Select matching text or place the caret before or after it. The plugin reads back the endpoints to verify the selection.

新版支持查询控件可用动作、精确滚动、切换视图、显示虚拟条目，以及把光标放在匹配文字前后。

# 2.3.3 — Windows OCR crop handling and text coordinates

- A crop that crosses a target window's edge now reads the intersecting area. The result reports the requested crop and the area actually read. Empty and disjoint crops are rejected.
- Text-only OCR returns visual rows with absolute screen centers. Small regions use 2× magnification by default. Callers can choose 1× or 2× when text is hard to recognize.
- OCR accepts surrounding whitespace in crop strings and preserves negative screen coordinates.

# 2.3.1 — save only the selected batch screenshot as an attachment

- Each explicit screenshot keeps its original file. On image-capable routes a
  batch saves at most one host attachment, for the frame it actually displays.
  Batch-level `delivery:"path"` now skips the attachment service for every step.
- A final UIA checkpoint needs no image attachment. If an ordinary step fails,
  the last successful explicit capture remains identified by its actual step.

# 2.3.0 — full access stops speaking for the user

- **Fixed (reported 2026-11-12):** in a `danger-full-access` session the host's approval policy
  is `never`, so the plugin's `{kind:'ask'}` for a high-risk action was auto-rejected **without
  ever showing a prompt**, and the host tool layer reported
  `Error: the user rejected tool "computer_key"` for a decision no human made
  (`computer_key {combo:"backspace"}`, autonomous mode, user had not touched the machine).
  `lib/approval-env.js` now reads the calling session's effective approval policy, sandbox mode
  and delegation identity per call, and `lib/policy.js` settles the ask against the channel that
  actually exists: **`autonomous` + proven full access runs it** under the human's standing
  grant; every other combination **refuses with a reason that names the exact blocker**. A real
  `ask` channel is untouched and still shows the host card and its `approval/asked` +
  `approval/decided` audit pair.
- **No widening:**
  - `standard` keeps failing closed. Full access is not an approval, and that mode's contract is
    per-action consent; it now refuses with a message naming the mode instead of running (or
    being mislabelled as a user rejection).
  - A **delegated subagent session never inherits the grant**: `@deepseek-ai/dsh-subagent` pins
    `approval/policy = never` on every child and copies the parent's sandbox mode, so those two
    facts are a child's default shape, not the human's grant.
  - Full access must come from a live per-session service (`sandboxPolicy.resolve({session}).mode`,
    then the `permissionPresets` projection). The deployment default (`shell.sandboxMode`) is
    never used, the throttled durable session record may only **narrow** the sandbox, and the
    approval policy is never taken from that cache. Unknown facts keep the old `ask`.
- **Attribution seam hardened:** `lib/approval-attribution.js` also installs through
  `ctx.inject(['tools'], …)` when the tool registry mounts after the plugin, ref-counts its
  wrappers per service (an out-of-order/FIFO unload can no longer leave a dead wrapper installed),
  reports `installed` / `awaiting-tools` / `unavailable` in the gate record, and rewrites only
  the exact legacy sentence for `computer_*` tools. A human rejection under `ask` is no longer
  hedged with a claim about what the human saw.
- **Diagnostics:** one `gate …` log line per `computer_*` call (automation mode, approval policy,
  sandbox mode and which service supplied each, delegation flag, raw vs final decision,
  attribution-seam state), plus `<DSH_HOME>/data/computer-use/policy.jsonl` — identities,
  coordinates and lengths only, **never typed text**, **launch URLs stripped of userinfo/query**,
  and bounded by a single `.1` rotation at 4 MiB. `escalated:"full-access"` marks an unanswerable
  ask that ran.
- **Tests:** new `build/test-approval-channel.mjs` (20 cases: the high-risk key/tool matrix across
  full access / workspace-write / ask / unknown / delegated, `standard` failing closed, the
  documented `readApprovalEnv` layering against throwing methods *and* throwing property getters,
  the real gate driven through `apply()`, `policy.jsonl` contents and target redaction, and the
  late-mount attribution seam). `build/test-approval-attribution.mjs` grows to 27 cases (answer
  channel wording, two-install FIFO disposal, registry without a seam).
  `build/test-policy.mjs` and `build/test-cycle-no-timeout.mjs` updated for the new bindings;
  `scripts/check-behavior.mjs` registers the new guard.
- No worker/native change.

# 2.2.9 — a host-debug click really reaches the host

- **Regression fixed:** the click path set a preliminary `blocked = "HOST-GUARDED"`
  label before calling `GuardHostDriving`. With debug ON + danger-full-access the
  gate returned allowed, but the generic `blocked != null` refusal still fired
  afterwards, so a click was refused as `HOST-GUARDED` even though both gates
  were open. Clear the preliminary label after `GuardHostDriving` allows; the
  dry-run verdict now reports the same decision without dispatching.
- Rebuilt the native worker and its source/binary manifest; the host-debug
  settings client (`"./client"` export) remains from 2.2.8.
- `build/test-host-gate.mjs` now pins the clear path and the dry-run decision.

# 2.2.8 — restore the host-debug settings client

- **Regression fixed:** `package.json` did not export `"./client"`, so
  `dsh-client-modules` silently skipped `client.js`; Settings never showed the
  「电脑操控（调试）」 section and the second HOST_DEBUG_GATE could not be
  opened. Add `"exports": { "./client": "./client.js" }` (the bundle and the
  `dsh.client` declaration were already present).
- `scripts/verify-package.mjs` now fails a package that lacks the client export
  or target, and `build/test-client-export.mjs` pins the shipped bundle's
  `settings.section`/API wiring. This is a packaging/identity guard, not a
  native behavior change.
- No worker/native change.

# 2.2.7 — deterministic 100 s leave backstop

- Add `lib/leave-timer.js`: the cycle-boundary skill is now backed by a real
  lease-expiry, not only by prose. After a non-desktop tool starts, the timer
  releases the lease if no `computer_*` call starts within **100 s**
  (`leaveDesktopGraceMs`; 0 disables). It is not an idle timeout: silence never
  arms it.
- Safety invariants: only the owner's own call can arm/cancel; the captured
  cycle id and claim are passed to `release` as the expected ownership, so a
  late timer can never release a newer cycle; a refusal from pause/question/
  handoff/in-flight is retried, not consumed; turn end, agent disposal, explicit
  release and plugin dispose clear it; timer errors are fail-open and never deny
  a non-computer tool.
- Local bookkeeping (`todo_write`, `read`, `write`, `edit`, `glob`, `grep`,
  terminal reads, `ask_user_question`) and `run_code` do not arm it; all other
  top-level tools do, including MCP/subagent/workflow/network work. A quick
  read→compute→type helper inside the grace is cancelled by the next actual
  computer start and never releases.
- `hold` does not extend the timer; an automatic release emits a visible notice
  and the skill tells the model to re-observe. `leaveDesktopGraceMs` is
  configurable in settings.
- Tests: new `build/test-leave-timer.mjs` (owner scope, cancel/re-arm, no
  reset, stale cycle, refusals/retries, turn/dispose cleanup, notice) plus the
  real hook/lifecycle integration in `build/test-cycle-no-timeout.mjs`.
- No native/runtime worker change; JS plugin only.

# 2.2.6 — cycle boundary, not a per-call release gate

- 2.2.5's "check before every tool call" over-corrected: it forced a release
  before quick read→compute→type helpers and could lose a transient scene. It
  also shipped the older task-scoped release sentence in two places.
- Replace it with one **cycle boundary**: a cycle covers one continuous desktop
  block. Release when the next step leaves that block for publish/upload/install/
  build/test/network/file-write/analysis/chat, or when you cannot name the next
  desktop action. Keep it for a quick readback you type straight back, a
  `run_code`/observation helper that continues the block, or a single short
  helper needed for the next click. An artifact in hand is a signal, not an
  automatic release point. `hold` is only for position-sensitive readback inside
  the block, never across a long command.
- Fix the contradictory "Release the cycle when desktop work is done" and
  "immediately after the final desktop action" sentences in `SKILL.md` and
  `references/lifecycle.md`.
- The shipped-manual guard now checks one boundary rule and the absence of the
  stale task-scoped sentences, rather than locking exact prose.
- No native/runtime behavior change; the worker is unchanged.

# 2.2.5 — release by the next action, not by task completion

- The bundled `computer-use` skill now starts with a **Release gate** applied
  before every tool call: if the next call does not need the mouse, keyboard,
  UI Automation, a screenshot or the same live clipboard, release first. The
  lease ends when the desktop artifact is obtained (token/clipboard text, a
  read value, a path, a saved file, a verified field, a captured image), not
  when the user's whole task or the turn ends.
- Explicit examples cover common non-token endings (screen text, UIA value,
  save/open path, screenshot), plus a self-audit: a non-`computer_*` call made
  while the cycle is still open means the release was missed.
- The shipped-manual guard now asserts that the next-action release gate is
  present, so a future edit cannot silently remove it.
- No native or runtime behavior change; the worker is unchanged.

# 2.2.4 — bounded handoff wait; issue #3/#4 verification

- `waitForHuman` now ends a silent, non-progressing handoff after 60 s with
  `HANDOFF_WAIT_TIMEOUT` (a retryable continuation, `handoffWait` attached), and
  probes `ping` every 5 s to recover a lost idle event. Every ACTIVE handoff
  event re-arms the inactivity deadline, so a human who keeps using the machine
  is not cut off. A physically held key/button gets five windows (about 5 minutes)
  and then `HANDOFF_HELD_TIMEOUT`, so a stale held state cannot wait out the
  cooperative 3,600,000 ms deadline. Both codes map through `handoffResult()` as
  `status:"continuation-required"` for the DSH tool and MCP paths, including after
  a mid-actuation `HUMAN_YIELD` rewrap. Host approval
  waits happen before `waitForHuman` and remain governed by the host. The probe
  is JS-side only; the native worker is unchanged (#3 problem 2).
- Regression coverage for #3/#4 on the production worker: idle mouse/keyboard
  input stays free (`revision=0`), actuation-time input publishes
  `handoff:yielding` then `handoff:idle` by itself, and the idle/yield phases are
  present in the audit log. The 1.3.0 idle-input guard is what fixed the
  approval-card click path in #3; 2.2.4 locks it in.
- Clarify docs: `computer_window` remains a cooperative tool with a
  3,600,000 ms budget; the new 60 s limit only ends a wait that is making no
  progress, not one where the human is still using the machine.
- Document the desktop settings fallback: if the host does not render the
  `computer-use` settings card, set `automationMode` on the `computer-use` row in
  the target profile's `cordis.patch.yml` (issue #3 problem 3).

# 2.2.3 — host debug gates: driving the Harness itself, only with two human gates

The host guard used to refuse EVERY driving op aimed at the DSH window — right for ordinary work
(the agent must never approve its own approvals, type as the human, or press Stop), but it also made
self-iteration (debugging another plugin in the SAME instance) impossible. This release keeps the
default and adds an explicit, human-opened debug mode.

- Two gates, both fail-closed, both set OUTSIDE a tool call: (1) the CALLING conversation is
  `danger-full-access` (the composer's 完全权限 pill), and (2) debug mode was switched on by hand in
  **设置 → 电脑操控（调试）**. Tools can read both and write neither.
- New settings page (`client.js`, `settings.section` slot) backed by a same-origin route
  `GET|POST /api/computer-use/host-debug`; the switch is stored host-side and read hot by the worker
  (500 ms), so toggling needs no restart.
- Refusals return `HOST_DEBUG_GATE` with actionable text and pop ONE notice card (10-minute dedupe,
  never blocking the failed call) naming both gates.
- With both gates open, driving the Harness window is allowed and every action is audited as
  `HOST-CONTROL`; `close`, `minimize` and `hide` of the Harness remain refused even then.
- A worker launched WITHOUT host identity (CLI, MCP, a test harness) also refuses those three on a
  `DeepSeek Harness.exe` window unless the caller passes `confirmHost:true` — added after a harness
  without the env vars sent `WM_CLOSE` to the real Harness on 2026-11-08.
- Tests: `build/test-host-gate.mjs` (source shape) and `build/live-host-gate.mjs` (real window:
  both-closed / each gate alone / both open / close refused / hot toggle). SKILL gains a
  "Driving the Harness itself (debug gates)" section.

Distribution: npm `latest` 2.2.3; markets follow npm. Loaded desktop hosts require a restart.
# 2.1.0 — one-call launch, proven focus, and a countdown that stops stuttering

New capabilities, all additive to the 2.0.x tool surface (20 → 21 tools).

- `computer_launch` accepts an optional `args` array: an executable starts with real arguments (a dedicated browser profile, a document path) in ONE call. Each array entry is one argument VALUE, quoted exactly once in the worker; empty entries, NUL and control characters are refused before dispatch. The target keeps the earlier high-risk escalation for executables/scripts/UNC/file: targets.
- `computer_focus {x,y,hwnd}` puts keyboard focus on a field and PROVES it before typing: it clicks the field, reports the UIA focused control (`controlType`/`name`/`automationId`), and proves a caret either from `GetGUIThreadInfo` or — when the OS reports none — from a two-frame blink comparison. `verified:false` must stop the caller from typing; typing follows the focused control, not the window.
- Countdown continuity: after one preparation countdown, further actions inside a sliding 5-second window show NO countdown of any duration; every dispatched mutation slides the window, and the window is reset when the hands-off state ends (release/calm/brake). The adaptive 1 s / 0.1 s cadence still applies once the window lapses.
- Same-input-family guards: a modal dialog of the same app (Find/Replace, Save As) no longer refuses keyboard input and screenshots as `INPUT_TARGET_CHANGED` / `KICKOFF-FOCUS-REQUIRED`. Same-window, same-process, descendant-process and owner/parent relationships count as one family; `activate` adopts a modal dialog and reports `hwnd` + `modalOf`. Mouse clicks keep the strict pixel-owner check — nothing is retargeted for clicks, and an unrelated window on top is still refused.
- `allowCovered` is forwarded to the tool surface and narrowed: it authorises only the target application's own embedded renderer (a descendant process, e.g. WeChat's article panel under Weixin.exe); an unrelated window on top yields `COVERED-UNRELATED` and nothing is clicked.
- `delivery:"path"` on `computer_shot`/`computer_batch` withholds the image block while writing the file; a batch-level request also demotes every step image, not just the checkpoint.
- The skill manual gains hard rules for modal dialogs, destructive document selection (never triple-click/`ctrl+a`; verify the selection before typing; `ctrl+z` after an unexpected change; Save As a new file), focus-with-caret verification before typing, and download paths (resolved from the KnownFolder registry value; Edge insecure-download blocks are reported after at most two attempts instead of retried in a loop).

Distribution: publish 2.1.0 to npm next first, then promote to latest after the usual maturation period (`scripts/release-channel.mjs`); only then promote the GitHub release. Market catalog refresh is independent. Loaded local hosts may require a restart; do not interrupt an active host automatically.
# 2.0.1 — npx entry for the embedded MCP server

No behavior change to the `computer_*` tools or to the plugin's loading path.

- `package.json` gains `bin`: both `dsh-codex-style-computer-use` and the `dsh-computer-use-mcp` alias point at `mcp/src/index.js`. The entry resolves `../../lib/core/index.js` and `../../lib/tool-contract.js` from the packed layout, so an install has no dependency gap; the server still starts observation-only unless the launching host sets `DSH_CU_ALLOW_INPUT=1`.
- The MCP server section of all nine READMEs documents `npx -y dsh-codex-style-computer-use` alongside the checkout form.
- `scripts/verify-package.mjs` now asserts every `bin` target exists and carries a node shebang, so a broken entry fails the package check instead of reaching users.
- Storefront assets published earlier on `main` — `docs/images/icon-180.png` (180×180) and the French, German, Spanish, Portuguese, Arabic, Russian and Persian READMEs — ship in this version.

Distribution: publish 2.0.1 to npm next first, then promote to latest after the 24-hour maturation period (`scripts/release-channel.mjs`). The `npx` command only resolves once a version carrying `bin` is the latest dist-tag; until then a checkout plus `node mcp/src/index.js` is the supported entry. Market catalog refresh is independent.

# 2.0.0 — guarded input, bounded evidence and recoverable desktop control

This major release changes default post-action text feedback and UIA query scope. Existing computer_* tool names remain available.

- Default compact text feedback uses a local point read; full and none remain explicit options. Default visual feedback is preserved. Click verificationRegion can name a separate effect area.
- UIA queries default to depth 6, 120 nodes and a 1200 ms soft budget. Filtered queries require a window; larger queries require an observed anchor. A single synchronous COM call remains non-interruptible.
- Full local evidence can be retrieved from bounded snapshots: 4 MiB retained JSON in memory, 32 MiB disk data, 64 records and 24-hour expiry with lazy cleanup. Disk failure falls back to memory; memory pressure returns complete already-collected evidence inline without replaying input.
- Window-management chords report receiver changes without mistaking expected key releases for a failed switch. Human interruption and host protection remain enforced; activate and reobserve the next target before continuing.
- Worker backpressure/recovery, input ownership, stale-target checks, drag/cursor geometry and cancellation cleanup are hardened.
- Adaptive preparation notice: 1 second initially, 0.1 seconds within a rolling 3-minute interval. Scene hold uses breathing deep blue; free mode permits human input. A compact tilted kite temporarily represents the agent pointer and restores native presentation on release.

Migration: callers relying on full automatic UIA output should use feedback:full. Prefer scoped point/anchor queries and inspect truncated/budget metadata. Cached snapshots are historical, not fresh verification. Pixels changing does not prove task success.

Release validation includes the actual packed Windows artifact and real host schema checks. Tests use isolated private desktops, fake input senders and offscreen rendering; they do not establish every application's behavior on a user's live desktop.

Distribution: publish 2.0.0 to npm next first. Follow scripts/release-channel.mjs to check and promote after the repository's 24-hour maturation period; only then promote the GitHub release to latest. Market catalog refresh is independent. Loaded local hosts may require restart; do not interrupt an active host automatically.

# 1.3.1 — worker-side grounding, UAC awareness and IME-safe text

- Add `computer_ocr`: text with per-word absolute-pixel boxes from the inbox Windows OCR engine (zero external dependencies; the union `Windows.winmd` ships in the package). Locate controls by name in zero-UIA applications instead of spending a screenshot.
- `computer_wait` mode `change` now returns `changeBounds` — where the change landed. Mode `stable` reports `caretSteady` when the only motion is a blinking caret (~1-2 Hz), instead of burning the full timeout.
- `computer_marks` accepts `uiaOnly` to pin identity by window and geometry when an animated neighbour keeps invalidating the sampled pixel signature; the click-time occlusion check still applies.
- Detect the Windows secure desktop (UAC prompt or lock screen) through an input-desktop probe: refuse to dispatch while it stands, notify the human in Chinese and English, and resume automatically once the normal desktop returns.
- Fix a measured IME incident: when the clipboard holds private formats the preservation lease could not snapshot (WeChat format 49161), paste was refused and the fallback re-typed CJK text through the IME, sending a garbled message. The worker now pastes without restoring and reports `clipboardRestore:"skipped-unpreservable-clipboard"` plus a warning.
- Indicators: every colour uses the same 1.6 cm DPI-derived rail (about 106 px at 175% scaling, up from a fixed 8 px). Breathing bands never go dark: thinking/asking 50..140, human handoff 90..160; deep blue remains steady. The pre-operation notice is now 1.2 s.
- A deliberate 16-pixel pointer move between actuations yields keyboard/mouse ownership for the whole live cycle, not only while an injection is in flight.
- Reduce false-positive and blind-retry noise: hide this worker's own overlay from `computer_state` windows, name the actual foreground (hwnd/pid/title) in `KICKOFF-FOCUS-REQUIRED`, name the offending `action[i]`/combo in high-risk batch refusals, and explain that a no-change click on an already-focused editor is expected.
- Reorganise the computer-use skill: generalised zero-UIA guidance, IME and clipboard rules at the top level with the measured WeChat case in `skills/computer-use/references/zero-uia-apps.md`.

# 1.3.0 — desktop lifecycle and indicators

- Allow ordinary user input outside actual actuation; align the deep-blue indicator with that boundary and remove its timed tail. Tolerate 16 pixels of pointer jitter during actuation.
- Show a purple 1.5-second notice before a new input call or coherent batch. Start the full countdown after the first visible frame; cancel on a stop and refresh evidence if the user changes the desktop.
- Return human handoff as a required continuation checkpoint with partial outcomes and batch resume positions, so the authorized task remains active.
- Isolate live cycles by session/agent/turn and by an exclusive native operating-system handle across workers. Recheck ownership after waits; serialize MCP calls.
- Add voluntary computer_ctrl release / cu_release. End desktop work while the chat continues, permit subsequent same-turn acquisition, and automatically release on normal completion without an exit-question menu.
- Preserve explicit manual pauses, questions, cancellation and Q termination. Retain the 1.2.3 approval-attribution compatibility fix.
- Restyle indicators as continuous square-corner 2-pixel rails with an 8-pixel glow. Keep ordinary states free of floating badges, use compact top hints for handoff/pause/preparation, and request overlay capture exclusion on supported Windows builds. Control state and animation timing are unchanged by this visual revision.

# 1.2.3 — automatic approval attribution compatibility

- Install the approval attribution correction automatically when the plugin loads. Normal package installation/update now covers computer-use calls on affected hosts, including batches.
- Delegate every request to the original host approval service, preserving grants, denial, cancellation and durable audit. Correct only the exact legacy rejection message; already-fixed hosts and other tools retain their own results.
- Restore the original method on unload, including Cordis traced service access. Add nine integrated-plugin regressions (23 total) and test the module from the actual packed archive in CI.

# 1.2.2 — host approval attribution tools (GitHub pre-release, 2026-10-19)

- Package the host approval attribution patch, upstream fixtures and 14 regressions in a new GitHub pre-release, with a separate patch-toolkit archive and a complete plugin tarball.
- Run the new regression guard in Windows CI. Plugin actuation and approval rules retain the 1.2.1 behavior; the host patch requires separate deployment.
- npm publication and market/latest promotion remain separate operations.

# Host approval attribution patch (2026-10-19; introduced with plugin 1.2.1)

- Add a portable patch utility for DSH Desktop 0.2.1-rc.2's compiled tool runtime. Automatic `never` refusals identify disabled approval prompts; answerer refusals identify the channel without asserting a human decision.
- Preserve approval outcomes, audit, cancellation and computer-use key policy. Include 14 regressions against upstream fixtures and document local live-host and independent loader verification.
- Preview by default, create output exclusively, reject unknown source shapes, and support verified fixed-length module output. Host deployment is a separate step.

# 1.2.1 — native attention request fix

- Import `randomUUID` explicitly in the attention transport so native `probe` and `raise` requests reach the helper instead of throwing a `ReferenceError` (issue #2).
- Exercise real native request/response round trips, unique request IDs and journal correlation. The release smoke test now sends a probe instead of stopping at helper readiness. Tests target an absent executable and do not raise real application windows.

# Distribution corrections (2026-10-03; npm runtime remains 1.2.0)

- Clarify the default non-strict pnpm 11.7.0 install behavior and the explicit strict-policy conditions; existing 1.2.0 users do not need to reinstall.
- Allow `CU_REGISTRY` for read-only publisher checks, include registry provenance in results and failures, and retain official-registry verification for `latest` promotion (issue #1).
- Document strict pnpm release-age failures for bare names, exact pins and npm tarball URLs. Include the exact 1.2.0 maturity time and a narrowly scoped optional exception.
- Add a publisher promotion guard: wait at least 24 hours before moving `latest`; reject missing registry evidence, wrong repository identity and downgrades.
- Reproduce old-name configuration loss with the official app-boot composer. Provide an explicit migration utility with backups, atomic replacement, concurrent-edit protection and a Windows PowerShell 5.1/Desktop Node launcher.
- Distinguish first-install hot loading from replacement/restart-required states and show the bundled Desktop CLI path.

# 1.2.0 — registry distribution and portable native runtime

- Publish as **dsh-codex-style-computer-use**; preserve the GitHub repository, tool names and settings namespace.
- Ship both native helpers with source and binary SHA-256 identities. Copy them into versioned user caches so running helpers do not lock package files during updates.
- Remove the runtime PowerShell 7 dependency. Source checkouts compile directly with the Windows .NET Framework compiler.
- No prepare/install/prepack hooks or packageManager bootstrap; all JS, skills, C# sources and native binaries are included.
- Preserve the 1.2.0-rc.2 input handoff and safety behavior. Old Git/tarball installs need one migration through the plugin UI because the old npm name is owned by another author.

# 1.2.0-rc.2

- Physical input immediately yields desktop control; sustained input or held keys/buttons for 2 seconds enters waiting; 3 quiet seconds after release permits fresh observation and automatic task continuation.
- Ctrl+Esc is the only physical-input persistent pause. Ctrl+Alt+R resumes; Ctrl+Alt+Q exits. Ordinary input, mouse distance/reversal/wheel counts, and screen corners never create STOP.
- Release only accepted owned key/button downs; preserve human-held input. Native stdin cancellation interrupts an in-flight action without a persistent pause.
- Show a gentle pale-yellow edge gradient during human ownership. Wait locally without model polling; do not replay partial writes.
- Preserve DSH Pet main-window exclusions and original topmost restoration.
- Avoid stop-lock/input-lock inversion during cross-process pause adoption. Physical Ctrl+Esc / Ctrl+Alt+R and host reload have been verified locally. Test scope is recorded in docs/RELEASE-1.2.0-rc.2.md.

# 1.1.2-rc.3

- Includes the retained DSH Pet topmost and main-window-selection fixes. Experimental local candidate: native clipboard and shared physical input validation are pending; do not replace a running host solely from fault-injection results.
- Release a chord's accepted key downs after send failure or cancellation, retain cleanup failures and refuse already-held chord keys. Interrupt long key holds between short waits.
- Preserve supported clipboard bytes and an initially empty clipboard. Compare the sequence and restore under one exclusive lock; a newer copy wins. Refuse unsupported formats before mutation.
- In automatic typing only, a proven pre-dispatch preservation refusal can fall back to Unicode. Explicit paste, clipboard conflicts, interruptions and unknown outcomes never trigger that fallback.
- Keep the three tested model routes and tool schemas unchanged; original receipts and full observations remain available.

# 1.1.2-rc.2

- Experimental local candidate: native clipboard and shared physical input validation are pending; do not replace a running host solely from fault-injection results.
- Release a chord's accepted key downs after send failure or cancellation, retain cleanup failures and refuse already-held chord keys. Interrupt long key holds between short waits.
- Preserve supported clipboard bytes and an initially empty clipboard. Compare the sequence and restore under one exclusive lock; a newer copy wins. Refuse unsupported formats before mutation.
- In automatic typing only, a proven pre-dispatch preservation refusal can fall back to Unicode. Explicit paste, clipboard conflicts, interruptions and unknown outcomes never trigger that fallback.
- Keep the three tested model routes and tool schemas unchanged; original receipts and full observations remain available.

# 1.1.2-rc.1

- Add model-specific post-input checkpoints without changing input dispatch: GLM 5.3 Flash and DeepSeek Flash return images, the tested GLM 5.3 Max route uses UIA/text after failing grounding controls. Keep explicit images and original receipts.
- Preserve batch checkpoints, cancellation and human brake checks. A failed observation does not turn successful input into a retryable error.
- Remove duplicate batch observation rendering; retain complete structured results. actionFeedback:false restores manual direct-action observations.
- Local validation candidate. Controlled real-model fixture tests and regression checks are recorded separately; shared-desktop handoff and floating-overlay native validation remain required before a new Orb plugin release.

# 1.1.1

- Refuse text input on a focused Button with no editable UIA pattern, before sending characters or writing the clipboard. Preserve custom-editor compatibility.
- Preserve explicit pre-dispatch refusal codes through the worker transport; keep uncertain failures unknown.
- Scope stable/change pixel waits to an optional observed hwnd. Refuse moved, minimized or unavailable targets and report the sampled region. Whole-desktop behavior remains the default.
- Sample all grid points for dimensions not divisible by the stride: prevent full-screen buffer overruns and truncated bottom rows.
- Explain which frame witness changed for STALE_MARK, without attributing it to a particular overlay. Update input-focus and evidence-based verification guidance.

Validation: baseline/new native fixtures, protocol guards, host runtime compatibility, and live GLM 5.3 Flash synthetic-image controls. Results and limits are documented separately.

# 1.1.0

Desktop tasks can now activate their tools per Agent, recover an observed UIA control after replacement with explicit unique-evidence checks, and request incremental observations while retaining complete snapshots.

- Idle Agents receive three activation/safety tools; active Agents receive the existing 18 controls plus the activation entry. Other Agents and children activate independently.
- Scoped name/id UIA queries issue target handles. Opt-in rebinding refuses ambiguous, changed-context or incomplete evidence. Broad queries avoid witness overhead by default.
- Explicit since bases produce lossless changes, including order. Each Agent retains 64 full observations, retrievable with snapshot. Missing or unsuitable bases return full output.
- Native screenshot transport, approval modes, cycle ownership and human brakes remain in place. Public installs keep the existing standard approval default.

Validation: 31 Windows guard scripts passed on the flattened release tree; the production DSH runtime/Node PTC compatibility checks cover Agent isolation and snapshot retrieval. Controlled native fixtures test successful recovery and zero extra button callbacks on refusals. Earlier model tests used the configured DeepSeek route; these are small controlled samples, not a claim of universal speed or reliability.

Requires Windows, Node.js >=22 and a DSH host providing scoped tool registration (including @deepseek-ai/dsh-scope). progressiveTools:false retains the original global tool surface on hosts providing those packages.

中文：新增按 Agent 加载工具、显式且唯一的 UIA 目标恢复、增量观察与完整快照取回。宽查询默认不生成恢复句柄，以控制额外开销；人为刹车、审批和控制会话归属仍然生效。
