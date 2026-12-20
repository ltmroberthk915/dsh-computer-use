# DSH 电脑操作增强版 · Windows

**5.0.0 Preview** 是跟随 DeepSeek Harness 官方 Computer Use 演进的前瞻改进版，由独立社区维护。在默认增强模式下，DSH 负责应用授权、窗口操作、投屏和虚拟指针。扩展让你在电脑操作中途接手，查看最后一步是否发出，在结果不明时先核对再继续。

[安装与迁移](#安装与迁移) · [版本记录](CHANGELOG.md) · [GitHub Releases](https://github.com/ltmroberthk915/dsh-computer-use/releases) · [开放插件市场](https://dshopen.org/zh/plugins/dsh-codex-style-computer-use/)

[English](README.md) · 中文 · [Français](README.fr.md) · [Deutsch](README.de.md) · [Español](README.es.md) · [Português](README.pt.md) · [العربية](README.ar.md) · [Русский](README.ru.md) · [فارسی](README.fa.md)

> **从 4.0.6 升级时请检查运行方式。** 模板默认使用 `desktopMode: enhanced` 和 `strictBackground: false`。要复现对照测试中的独立严格后台配置，请在单独的配置中显式选择。包名仍为 `dsh-codex-style-computer-use`，插件 ID 仍为 `computer-use`。

[查看 Windows 实测报告](https://ltmroberthk915.github.io/dsh-computer-use/)。5.0 的独立严格后台模式分别与 4.0.6 独立模式、DSH 内置电脑操作对照，每项对照计划 60 轮、30 对。单机任务涵盖 WinForms、WPF 表单写入，以及 VS Code、Chrome 查单。各批单独记录判定和停测原因，完成 60 轮仍须核对验收结果。范围不含默认增强模式、浏览器桥或 MCP。

## 从一张演练工单开始

> 请在后台打开演练工单 A17。如果它还没分派，就分给现场二组，只保存一次。重新打开工单，告诉我组别和保存回执。需要我接手、切到前台或无法确认保存结果时，请先停下来。

| 操作现场 | 可以核对什么 |
| --- | --- |
| DSH 弹出应用授权卡 | 确认应用身份。若选择没有得到确认，本轮禁止重试选择或改用本地桌面工具，仍可停止和释放控制。 |
| 保存时你碰了鼠标或接手操作 | 恢复后先重新读取工单，核对组别、回执和保存次数。中断前已经发出的输入可能仍会生效。 |
| 你正在另一个窗口打字 | 严格后台在增强模式下限制系统输入和主动激活，在独立模式下只允许向经核验的控件写入。应用自身仍可能弹窗或激活，采样也可能漏掉短暂切换。 |

请先在可丢弃的演练窗口测试。让助手运行 `computer_ctrl {action:"backend"}`，查看当前入口与严格后台设置。增强模式还可查看最近一次官方操作结果。此查询不会申请控制桌面。

**增强模式如何工作。** 智能体先加载并签收[扩展规程](skills/windows-computer-use-plus/SKILL.md) `windows-computer-use-plus`，再按要求读取 DSH 自带的 `computer-use` 规程。`computer_checkpoint` 让当前智能体检查自己的最近动作与观察状态。`computer_window_ocr` 只读取最近一次已授权的官方窗口截图，适合从控件树没有暴露的区域找字。界面改变后先重新截图。`computer_ctrl` 保留状态、签收、释放、暂停和退出，另有 `computer_use_activate` 和 `computer_ask`。常规窗口动作通过 DSH 的官方入口完成。

**读懂操作结果。** `not-dispatched` 表示扩展在提交前阻止了操作，或提供方明确报告没有派发。`returned` 表示提供方已经返回，业务是否成功仍要回读。`unconfirmed` 表示实际效果未知，请停止输入，只读核对应用中的记录，切勿重发。

增强模式在内存中保留当前智能体最近 16 次输入的回执。OCR 使用本轮 30 秒内的最新官方 PNG 或 JPEG 截图，最多 8 MiB、约 1600 万像素，并受 Windows OCR 尺寸限制。文字坐标相对于该图。此模式开启严格后台后，须使用近期运行列表中的准确应用 ID，并核实窗口在后台。显式激活、系统输入、直接打字、粘贴及滚动会被阻止。无法确认前台时，只能在授权范围内核对现有证据，停止后续输入。

如果应用恰好在列出后、选中前关闭，官方选择流程仍可能重新启动它。严格模式也有这个限制。绝对不允许启动应用的任务应停止选择。

## 安装与迁移

1. **确认环境。** 本预览针对 Windows x64 和 DSH Desktop `0.3.0-rc.4`，需要 Node.js 22 或更新版本。默认增强模式需要开启 DSH 内置的电脑操作。复现实测时请使用单独配置，关闭内置电脑操作，再启用独立严格后台。
2. **选择安装来源。** 先到 [GitHub Releases](https://github.com/ltmroberthk915/dsh-computer-use/releases) 查找 `v5.0.0` 下的 `dsh-codex-style-computer-use-5.0.0.tgz`。如有该文件，按发布页的 SHA-256 校验后，在单独的测试配置中安装。若配置直接引用安装包，请保留该文件。使用 DSH 市场时搜索 `dsh-codex-style-computer-use`，确认实际提供的版本。[npm](https://www.npmjs.com/package/dsh-codex-style-computer-use?activeTab=versions) 的 `next` 和 `latest` 可能指向不同版本，市场同步也可能滞后。
3. **检查原配置。** 从 4.x 升级前保留旧包、当前配置及自定义的 `helperPath` 和 `workerExe`。复核 `automationMode`、`dryRun` 与启用状态。已有设置可能覆盖默认值。早期 Git 安装的旧名 `dsh-computer-use` 与当前 npm 包不同，迁移时只更新本插件的覆盖项。
4. **重启并检查。** 从托盘退出 DSH 后重新打开，在新会话中查询 `backend`。增强模式应显示 `primary:"dsh-cua"`，独立模式应显示 `primary:"community"`。先核对下方设置，再用演练工单验证授权、暂停和回读。若使用浏览器桥接，确认扩展弹窗中的“扩展”和“主机”均为 `5.0.0`，旧版可在 Chrome 或 Edge 的扩展管理页重新加载本包的 `lib/browser/extension`。
5. **回退。** 结束桌面操作并核对未确认的写入，恢复原安装包和此前的配置。只恢复与原版本匹配的自定义路径。重启并复查入口和权限。回退不会撤销已发生的应用操作。

### 选择运行方式

在插件设置中配置下列选项。手工维护 `cordis.patch.yml` 时，将需要的键合并到目标配置中 `id: computer-use` 的 `config` 下，保留其他设置。

| 选项 | 默认值 | 适用场景 |
| --- | --- | --- |
| `desktopMode` | `enhanced` | 使用官方 DSH 电脑操作。应用授权、操作事件、预览和动画取决于 DSH 及其平台设置。 |
| `strictBackground` | `false` | 设为 `true` 时，增强模式限制官方路径的系统输入与主动激活，独立模式仅允许在核验后的可写文本框设置值、调用普通按钮。两种模式都无法保证应用自身不切换焦点。浏览器桥和 MCP 各自管理输入。 |
| `workerExe` | 空 | 社区插件的原生执行程序路径。留空时优先使用包内经核验的预编译程序。 |
| `automationMode` | `standard` | 默认对受控操作请求审批，没有可用审批渠道时拒绝。此设置与 DSH 的应用访问授权分别生效。 |

**复现 5.0 联测配置。** 在单独配置中关闭 DSH 内置电脑操作，设置 `desktopMode: standalone` 和 `strictBackground: true`，将 `workerExe` 留空。重启后核对 `desktopMode:"standalone"`、`primary:"community"`、`providerRegistered:false` 和 `strictBackground:true`。官方提供方仍在运行时，本地执行会被拦截。独立模式沿用社区工具及其审批，官方应用授权、投屏和动画不覆盖它。授权或写入结果不明时，禁止切换模式重试。

**区分两类原生程序。** `helperPath` 指向 DSH 的官方助手。4.0.5 的可选助手基于 `0.3.0-rc.1`，请在测试配置中移除这个旧覆盖项，让增强模式使用新版 DSH 自带助手。独立模式通过 `workerExe` 选择社区执行程序，自定义路径可能绕过本包的已测版本。安装扩展不会替换官方原生文件。

### 人工接管和权限

- 在插件控制桌面期间，按 **Ctrl+Esc** 暂停，**Ctrl+Alt+R** 恢复，**Ctrl+Alt+Q** 结束本轮控制。普通键鼠接管与手动暂停不同。归还后需重新观察实际窗口。已经送达应用的动作无法依靠急停撤销。
- `read-only` 禁止受控输入，选择应用也可能需要授权。`autonomous` 仅在高风险操作上请求额外确认。已验证的非委派完全权限会话若无法弹卡，可能按已有授权放行并记入审计。`unrestricted` 允许插件策略层的操作。更改这些设置不会自动获得官方应用授权。
- 策略记录位于 `$DSH_HOME/data/computer-use/policy.jsonl`。独立模式截图默认保存在 `$DSH_HOME/data/computer-use/shots`。注意截图和 OCR 结果可能包含屏幕上可见的敏感内容。清除观察缓存不会删除这些截图。

## 已有工作流

**独立模式开启严格后台时**，先读取并签收[扩展规程](skills/windows-computer-use-plus/SKILL.md)。查单可对已授权的窗口使用 `computer_uia {hwnd,visibleText:true,finish:true}`。写入前用 `computer_uia {hwnd}` 核验控件，再用 `computer_uia_act` 设置文本并读回。确认无误后只提交一次，核对业务回执和释放状态。`finish:true` 请求释放控制权。严格模式下，调用按钮后默认读回当前窗口并请求释放。仅在中间步骤的按钮上指定 `finish:false`。释放成功也要单独核对保存结果。焦点变化或结果不明时停止输入。

**独立模式关闭严格后台时**，还可使用 `computer_click`、`computer_marks` 和 `computer_batch`。已知步骤可串行执行并请求 `receipt:"summary"`。检查失败位置和中断断点，必要时重新读取应用。以下为社区本地工具的接管演示。

<details>
<summary>查看本地桌面接管演示</summary>

![本地桌面操作从预告、执行到用户接管和归还的状态变化](docs/images/computer-use-states.gif)

</details>

**Chrome 与 Edge。** 配对可选的浏览器扩展后，用 `@` 指定已打开的页面。它沿用该标签页的登录状态，网页访问权限单独管理。先读取页面，导航后重新获取快照。请只引用打算交给助手操作的标签页。

**独立 MCP。** 从仓库运行 `node mcp/src/index.js` 可启动 stdio 服务。默认仅观察，输入由调用方宿主通过 `DSH_CU_ALLOW_INPUT=1` 控制。MCP 不使用 DSH 的应用授权和审批界面。`npx -y dsh-codex-style-computer-use` 未指定版本，请先核对实际使用的版本。

[4.0.6 完整中文手册](https://github.com/ltmroberthk915/dsh-computer-use/blob/v4.0.6/README.zh.md) · [MIT 许可](LICENSE)
