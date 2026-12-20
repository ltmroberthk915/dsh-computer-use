# Enhanced Computer Use for DSH on Windows

**5.0.0 Preview** is an independent, forward-looking community extension that follows the evolution of Computer Use in DeepSeek Harness. In the default enhanced mode, DSH handles app permissions, window actions, live previews and the virtual pointer. Take over mid-task, check whether the last action was sent and verify the result before continuing.

[Install and migrate](#install-and-migrate) · [Changelog](CHANGELOG.md) · [GitHub Releases](https://github.com/ltmroberthk915/dsh-computer-use/releases) · [Open Plugin Market](https://dshopen.org/zh/plugins/dsh-codex-style-computer-use/)

English · [中文](README.zh.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Español](README.es.md) · [Português](README.pt.md) · [العربية](README.ar.md) · [Русский](README.ru.md) · [فارسی](README.fa.md)

> **Upgrading from 4.0.6?** The template uses `desktopMode: enhanced` and `strictBackground: false`. To try the strict standalone configuration used in the comparisons, choose it explicitly in a separate profile. The package is still `dsh-codex-style-computer-use` and the plugin ID is `computer-use`.

[Windows test reports](https://ltmroberthk915.github.io/dsh-computer-use/). Each comparison schedules 60 model turns in 30 matched pairs. The 5.0 candidate uses strict standalone mode. One comparison uses 4.0.6 in standalone mode as the baseline. A separate comparison uses built-in DSH Computer Use. Tests on one machine cover WinForms and WPF form writes and VS Code and Chrome lookups. Check the verdict for each batch, including early stops. Completing 60 turns alone does not establish a pass. This scope excludes the default enhanced mode, the browser bridge and MCP.

## Start with a test ticket

> Open test ticket A17 in the background. If it is still unassigned, assign it to Team 2 and save once. Reopen the ticket and report the team and confirmation number. Stop if you need my help, need to bring the app forward or cannot tell whether it was saved.

| What happens | What to check |
| --- | --- |
| DSH asks to access the app | Verify the app identity. If selection remains unconfirmed, the extension blocks another selection and local desktop access for this turn. You can still stop or release control. |
| You take over while the agent saves | Read the ticket again after handing control back. Verify the team, confirmation number and save count. An action sent before the interruption may have taken effect. |
| You are typing in another window | Strict background mode restricts system input and explicit activation in enhanced mode. In standalone mode, it limits writes to verified controls. Applications can still bring themselves forward, and sampling can miss brief changes. |

Use a disposable test window first. Ask the agent to run `computer_ctrl {action:"backend"}` to check the active desktop route and strict background setting without taking desktop control. Enhanced mode also reports the agent’s latest official action result.

**How enhanced mode works.** The agent reads and acknowledges the [`windows-computer-use-plus` procedure](skills/windows-computer-use-plus/SKILL.md), then reads DSH’s separate `computer-use` procedure before using the official entry. Use `computer_checkpoint` to check the current agent’s latest action and observation status. `computer_window_ocr` reads text only from the latest authorized DSH window screenshot. Capture a fresh image after the UI changes. `computer_ctrl` handles status, acknowledgement, release, pause and exit. `computer_use_activate` and `computer_ask` remain available. DSH provides the main window controls.

**Read the outcome before acting.** `not-dispatched` means the extension stopped the action before submission or the provider explicitly reported no dispatch. `returned` means the provider responded. Check the app for the actual result. If you see `unconfirmed`, stop input and verify the effect through read-only checks. Do not resubmit the action.

Enhanced mode keeps receipts in memory for the current agent’s last 16 inputs. OCR uses a PNG or JPEG screenshot from this agent and turn within 30 seconds, up to 8 MiB and 16 million pixels, subject to Windows OCR limits. Word coordinates refer to that image. With strict background controls enabled on this route, use the exact ID from a recent list of running apps and a verifiable background window. Explicit activation, system input, text typing, paste and scroll are blocked. If foreground state is uncertain, stop input and inspect only the authorized evidence.

An application that closes between discovery and selection may be relaunched by DSH during selection, even in strict mode. When relaunch is unacceptable, do not select it.

## Install and migrate

1. **Check your environment.** This preview targets Windows x64 and DSH Desktop `0.3.0-rc.4` with Node.js 22 or later. The default enhanced mode requires built-in Computer Use. To reproduce the benchmark configuration, disable built-in Computer Use in a separate profile and follow the standalone instructions below.
2. **Choose the source.** For this preview, check [GitHub Releases](https://github.com/ltmroberthk915/dsh-computer-use/releases) for `v5.0.0` and its `dsh-codex-style-computer-use-5.0.0.tgz` asset. Verify the SHA-256 against the release checksum before installing the file in a separate test profile. Keep the archive if the profile references it. For a market install, search for `dsh-codex-style-computer-use` and check the offered version. On [npm](https://www.npmjs.com/package/dsh-codex-style-computer-use?activeTab=versions), check the current `next` and `latest` tags. They can point to different versions, and the market may update later.
3. **Preserve your settings.** Before leaving 4.x, keep the prior archive, plugin configuration and any custom `helperPath` and `workerExe` values. Check `automationMode`, `dryRun` and the enabled state. Existing settings can override the defaults. When migrating an early Git install named `dsh-computer-use`, update only this plugin’s override to the current package name.
4. **Restart and check.** Quit DSH from the tray, reopen it and query `backend` in a new conversation. Look for `primary:"dsh-cua"` in enhanced mode or `primary:"community"` in standalone mode. Confirm the settings below before testing permissions, pause and readback with a test ticket. If using the browser bridge, check that both the extension and host show `5.0.0` in the extension popup. Reload this package’s `lib/browser/extension` in Chrome or Edge if the old version is still present.
5. **Roll back if needed.** End desktop control, check any pending write and restore the previous package and settings. Restore custom paths only for matching versions. Restart and verify the reported entry and permissions. Rolling back leaves changes already made in applications intact.

### Choose the desktop mode

Use plugin settings, or merge the following keys under `config` for `id: computer-use` in the target profile’s `cordis.patch.yml`. Keep unrelated settings intact.

| Key | Default | Behavior |
| --- | --- | --- |
| `desktopMode` | `enhanced` | Use DSH Computer Use. App access, operation events, previews and pointer animation depend on DSH and platform settings. |
| `strictBackground` | `false` | When enabled, enhanced mode restricts system input and explicit activation. Standalone mode allows only setting values in verified writable edit fields and invoking ordinary buttons. Applications can still change focus. The browser bridge and MCP have separate controls. |
| `workerExe` | Empty | Path to the community desktop worker. Leave empty to prefer the verified prebuilt worker in this package. |
| `automationMode` | `standard` | Requests action approval by default. If an approval cannot be requested, the extension declines the action. DSH app access is a separate permission. |

**Reproduce the 5.0 comparison settings.** Disable built-in Computer Use in a separate profile. Set `desktopMode: standalone` and `strictBackground: true` and leave `workerExe` empty. Restart and check for `desktopMode:"standalone"`, `primary:"community"`, `providerRegistered:false` and `strictBackground:true`. Local execution stays blocked while the official provider is active. Standalone tools use their own approvals. DSH app access, casting and animation do not cover these actions. Never switch modes to retry an unconfirmed permission or write.

**Check both native paths.** `helperPath` selects the official DSH helper. The optional 4.0.5 helper targeted `0.3.0-rc.1`. Remove the old override in the test profile so enhanced mode uses the current DSH helper. Standalone mode uses `workerExe` for the community worker. An override can bypass the tested binary. The extension leaves DSH’s installed binaries untouched.

### Handoff and permissions

- During desktop control, press **Ctrl+Esc** to pause, **Ctrl+Alt+R** to resume or **Ctrl+Alt+Q** to end control for the turn. After a temporary handoff, recheck the window before acting. An emergency stop cannot undo input that has already reached the app.
- `read-only` blocks controlled input. Selecting an app can itself require permission. `autonomous` asks for extra confirmation on high-risk actions. When prompts are unavailable, a verified, non-delegated full-access session may proceed under its existing grant, with an audit record. `unrestricted` permits actions at the plugin policy layer. DSH app authorization remains separate.
- See `$DSH_HOME/data/computer-use/policy.jsonl` for policy decisions. Standalone screenshots default to `$DSH_HOME/data/computer-use/shots`. Screenshots and OCR can contain visible sensitive information. Clearing the observation cache leaves screenshots intact.

## Existing workflows

**Standalone with strict background enabled.** Read and acknowledge the [extension procedure](skills/windows-computer-use-plus/SKILL.md). For a lookup in an authorized window, use `computer_uia {hwnd,visibleText:true,finish:true}`. For edits, inspect the controls with `computer_uia {hwnd}`, use `computer_uia_act` to set the value and read it back. Submit once, then check the application receipt and release status separately. `finish:true` requests release. Strict button invocation reads the window and requests release by default. Use `finish:false` only on an intermediate button. A successful release does not confirm a save. Stop input if focus changes or the result is uncertain.

**Standalone with strict background disabled.** Additional tools include `computer_click`, `computer_marks` and `computer_batch`. Run a known sequence with `computer_batch` and request `receipt:"summary"` for a paged action summary. Check failures and recovery checkpoints against the current app state.

<details>
<summary>Watch the standalone desktop handoff demo</summary>

![Local desktop automation warning, execution, handoff and return of control](docs/images/computer-use-states.gif)

</details>

**Chrome and Edge.** Pair the optional extension and use `@` to select an existing tab. The browser bridge uses that tab’s signed-in session and its own access controls. Read the page before acting and take a fresh snapshot after navigation. Share only tabs you intend the agent to use.

**Standalone MCP.** Run `node mcp/src/index.js` from the repository for the stdio server. Observation is the default. The calling host controls input through `DSH_CU_ALLOW_INPUT=1`. MCP runs outside DSH’s app permission and approval UI. The command `npx -y dsh-codex-style-computer-use` does not pin 5.0.0. Check the resolved version before use.

[Full 4.0.6 manual](https://github.com/ltmroberthk915/dsh-computer-use/blob/v4.0.6/README.md) · [MIT license](LICENSE)
