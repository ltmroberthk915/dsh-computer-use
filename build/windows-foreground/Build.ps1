#Requires -Version 7
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Original,
    [Parameter(Mandatory)][string]$WorkDir,
    [string]$Cache,
    [switch]$OptimizeReads
)
$ErrorActionPreference='Stop'
$original=(Resolve-Path -LiteralPath $Original).Path
$repo=(Resolve-Path -LiteralPath "$PSScriptRoot/../..").Path
$runtimeFiles=Get-Content -LiteralPath "$PSScriptRoot/runtime.json" -Raw | ConvertFrom-Json
foreach ($entry in $runtimeFiles) {
    if ((Get-FileHash -LiteralPath "$original/$($entry.name)").Hash -ne $entry.sha256) {
        throw "Unsupported DSH Desktop build ($($entry.name)). This kit requires Windows x64 0.3.0-rc.4."
    }
}
if ((Get-FileHash -LiteralPath "$repo/lib/core/winmd/Windows.winmd").Hash -ne 'E2DEE80D011CB9FC1276A0BD9F244F7A58D5CA72FE906A56E90D61C68CF8601A') {
    throw 'Windows.winmd does not match the build kit.'
}
if ($Cache) { $Cache=(Resolve-Path -LiteralPath $Cache).Path }
if (Test-Path -LiteralPath $WorkDir) {throw 'Provide a new build directory outside a Git checkout.'}
$work=(New-Item -Path $WorkDir -ItemType Directory).FullName
$native="$work/bin"
$src=(New-Item -Path "$work/source" -ItemType Directory).FullName
function Get-VerifiedInput([string]$name,[string]$url,[string]$hash,[string]$out) {
    if($Cache){ Copy-Item -LiteralPath "$Cache/$name" -Destination $out }
    else { Invoke-WebRequest -Uri $url -OutFile $out -MaximumRetryCount 2 -RetryIntervalSec 2 }
    if((Get-FileHash -LiteralPath $out).Hash -ne $hash){throw "SHA-256 mismatch $name"}
}
$base='https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/dsh-v0.3.0-rc.4/packages/computer-use/cua-windows/native/entry'
$inputs=Get-Content "$PSScriptRoot/upstream.json" -Raw | ConvertFrom-Json
foreach ($entry in $inputs) {
    $name=$entry.name
    Get-VerifiedInput $name "$base/$name" $entry.sha256 "$src/$name"
}
$patch="$PSScriptRoot/provider.patch"
git -C $src -c core.autocrlf=false apply --no-index --check $patch
if ($LASTEXITCODE) {throw 'Patch check failed'}
git -C $src -c core.autocrlf=false apply --no-index $patch
if ($LASTEXITCODE) {throw 'Patch failed'}
foreach ($file in 'Accessibility.cs','AccessibilityActions.cs','DesktopExecutor.cs','Input.cs') {
    $expected=($inputs | Where-Object name -eq $file).sha256
    if ((Get-FileHash -LiteralPath "$src/$file").Hash -eq $expected) {
        throw "Patch did not update $file. Use a build directory outside a Git checkout."
    }
}
git -C $src -c core.autocrlf=false apply --no-index --reverse --check $patch
if ($LASTEXITCODE) {throw 'Patched source failed the reverse patch check'}
if ($OptimizeReads) {
    $perfPatch="$PSScriptRoot/performance.patch"
    git -C $src -c core.autocrlf=false apply --no-index --check $perfPatch
    if ($LASTEXITCODE) {throw 'Performance patch check failed'}
    git -C $src -c core.autocrlf=false apply --no-index $perfPatch
    if ($LASTEXITCODE) {throw 'Performance patch failed'}
    git -C $src -c core.autocrlf=false apply --no-index --reverse --check $perfPatch
    if ($LASTEXITCODE) {throw 'Performance patch failed the reverse patch check'}
}
Copy-Item "$src/app.manifest" $work
foreach ($item in Get-ChildItem "$src/*.cs","$PSScriptRoot/BackgroundControl.cs","$PSScriptRoot/QuietPattern.cs") {
    Copy-Item $item.FullName "$work/cua-windows_native_entry_$($item.Name)"
}
function Get-PinnedPackage($id,$version,$folder,$hash){
    $file="$id.$version.nupkg"
    Get-VerifiedInput $file "https://api.nuget.org/v3-flatcontainer/$id/$version/$file" $hash "$work/$folder.zip"
    [IO.Compression.ZipFile]::ExtractToDirectory("$work/$folder.zip","$work/$folder")
}
Get-PinnedPackage 'microsoft.net.compilers.toolset' '5.0.0' 'microsoft.net.compilers.toolset' 'E3F0207E7A8CAF2CF79AD8F276EB20B2B880B3A7BB0E8AD27B4D3183D0A81627'
Get-PinnedPackage 'interop.uiautomationclient' '10.19041.0' 'interop' '0D2ED17DB2CB13A262F0580AB992DB87577651C25A9899053DF4114B4D9FF3B1'
Get-PinnedPackage 'polyfill' '12.0.0' 'polyfill' 'A6E85CC0758283F0AAF24B65BA99C69E0AFA7734A056E30A8A8BC468EA55135F'
Push-Location $work
try {
New-Item -ItemType Directory -Path $native -Force|Out-Null
$runtime="$env:windir\Microsoft.NET\Framework64\v4.0.30319"
$gac="$env:windir\Microsoft.NET\assembly\GAC_MSIL"
$refs=@("$runtime\netstandard.dll","$runtime\System.ValueTuple.dll",'System.dll','System.Core.dll','System.Drawing.dll','System.Windows.Forms.dll','System.Xml.dll','System.Data.dll','System.Numerics.dll','System.Net.Http.dll',"$runtime\System.Runtime.dll","$runtime\System.Runtime.InteropServices.WindowsRuntime.dll","$runtime\System.Runtime.Extensions.dll","$gac\System.Runtime.WindowsRuntime\v4.0_4.0.0.0__b77a5c561934e089\System.Runtime.WindowsRuntime.dll","$repo\lib\core\winmd\Windows.winmd")
$refs+=@('UIAutomationClient','UIAutomationTypes','WindowsBase'|ForEach-Object {"$gac\$_\v4.0_4.0.0.0__31bf3856ad364e35\$_.dll"})
$refs+=@($runtimeFiles | Where-Object name -Like '*.dll' | ForEach-Object { "$original\$($_.name)" })
$refs=$refs|ForEach-Object {"/reference:$_"}
$buildTag = if ($OptimizeReads) { '.perf' } else { '' }
@"
global using System;
global using System.Linq;
global using System.Threading;
global using System.Threading.Tasks;
global using System.Net.Http;
[assembly:System.Reflection.AssemblyVersion("1.0.0.0")]
[assembly:System.Reflection.AssemblyInformationalVersion("5.0.0-local+dsh.0.3.0-rc.4$buildTag")]
"@|Set-Content global.cs
$csc="$work\microsoft.net.compilers.toolset\tasks\net472\csc.exe"
& $csc /nologo /langversion:preview /unsafe /nullable:enable /link:interop\lib\net45\Interop.UIAutomationClient.dll /target:exe /platform:x64 /deterministic /optimize+ /win32manifest:app.manifest /define:NET48,NETFRAMEWORK,AllowUnsafeBlocks,FeatureValueTuple,FeatureRuntimeInformation,FeatureMemory,FeatureValueTask,FeatureAsyncInterfaces,FeatureNumerics,FeatureHttp /out:"$native\dsh-cua-windows.exe" @refs global.cs .\cua-windows_native_entry_*.cs /recurse:.\polyfill\contentFiles\cs\net48\*.cs > "$work/compile.txt"
if ($LASTEXITCODE) { Get-Content compile.txt -Tail 15; throw 'Build failed' }
foreach ($entry in $runtimeFiles) {
    if ($entry.name -eq 'dsh-cua-windows.exe') { continue }
    Copy-Item -LiteralPath "$original/$($entry.name)" -Destination $native
    if ((Get-FileHash -LiteralPath "$native/$($entry.name)").Hash -ne $entry.sha256) {
        throw "Runtime copy mismatch for $($entry.name). Discard the incomplete build."
    }
}
Get-FileHash "$native/dsh-cua-windows.exe"
} finally {Pop-Location}
