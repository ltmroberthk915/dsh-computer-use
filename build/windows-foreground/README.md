# Windows foreground control for DSH 0.3.0-rc.1 x64

This optional component is the 4.0.5 native companion for extension 4.0.6. Ordinary installation leaves the bundled DSH helper in place. The patch handles supported Windows and WinForms controls and disables automatic focus for supported UI Automation patterns. Applications can still raise their own windows.

Use PowerShell 7, Git, .NET Framework 4.8 and the included lib/core/winmd/Windows.winmd. Run Build.ps1 with -Original pointing to the official win-x64 directory and -WorkDir pointing to a new directory outside Git. It checks the original executable, [upstream sources](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.3.0-rc.1/packages/experimental/cua-windows/native/entry) and compiler dependencies by SHA-256. The build never changes the installed application.

Keep the entire resulting bin directory together. Set the cua-windows provider config.helperPath to the absolute path of bin/dsh-cua-windows.exe in the desktop profile and restart DSH. Remove that override and restart to revert. Recheck compatibility before updating DSH. The original DSH binaries are not redistributed here.
