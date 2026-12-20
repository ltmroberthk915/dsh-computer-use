# Optional background helper for DSH Desktop 0.3.0-rc.4 on Windows x64

The patches contain context from DeepSeek Harness, distributed under the [DeepSeek MIT license](DeepSeek.LICENSE.txt). The additional Windows interop code retains its [original license](Interop.LICENSE.txt). This is an independent community modification.

The 5.0 build kit leaves the bundled helper in place. It adds background notifications for selected Windows and WinForms controls, suppresses automatic focus for supported UI Automation actions and samples foreground changes after an invocation. Applications can still raise their own windows. Start with the bundled helper and use the optional build only for a reproducible focus issue.

Use PowerShell 7, Git, .NET Framework 4.8 and the included `lib/core/winmd/Windows.winmd`. Run `Build.ps1 -Original <win-x64> -WorkDir <new-directory>` outside the source checkout. Find the original directory under `resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/dsh-cua-windows/native/bin/win-x64` in the installed desktop application. An optional `-Cache` directory can supply the 40 upstream files and three NuGet packages by filename for an offline build.

The script checks [upstream sources](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.3.0-rc.4/packages/computer-use/cua-windows/native/entry), compiler packages, Windows metadata and all 25 original runtime files by SHA-256. The build retains the rc.4 input release and window capture code. A mismatch requires reviewing the source and runtime version together. Avoid carrying a helper built against rc.1 into this release.

Add `-OptimizeReads` for the performance build. This applies [performance.patch](performance.patch) after [provider.patch](provider.patch) and appends `.perf` to the executable's product version. It looks up the current session directly by process ID on every check. The WTS and input desktop checks remain in place. Each fresh UI Automation root read requests all required properties in one call. Only the property list is reused. Window identity checks, node and depth limits, cancellation and timeout handling stay in place.

Keep the entire output `bin` directory together. The executable is a locally compiled, unsigned build. To opt in, set the desktop profile's `cua-windows.config.helperPath` to the absolute path of `bin/dsh-cua-windows.exe` and restart DSH. Remove that override and restart to restore the bundled helper. Recheck compatibility on each DSH upgrade. The kit contains no original DSH binaries.
