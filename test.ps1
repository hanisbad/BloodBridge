#requires -Version 7.4
[CmdletBinding()]
param([switch]$Browser, [switch]$AllBrowsers, [switch]$SkipBuild)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$oldPath = $env:Path
$oldCC = $env:BLOOD_CC
$oldCache = $env:BLOOD_NO_VERDICT_CACHE
Push-Location $PSScriptRoot
try {
    $env:Path = "$env:ProgramFiles\LLVM\bin;$env:Path"
    if (!$env:BLOOD_CC) { $env:BLOOD_CC = 'clang' }
    blood check
    blood lint
    $env:BLOOD_NO_VERDICT_CACHE = '1'
    blood test
    if (!$SkipBuild) { & "$PSScriptRoot\build.ps1" }
    npm --prefix packages/client test
    node tests/artifacts.mjs
    node tests/hosts.mjs
    & "$PSScriptRoot\tests\registration.ps1"
    if ($Browser -or $AllBrowsers) {
        $browsers = if ($AllBrowsers) { 'chrome,chromium,edge,brave,firefox' } else { 'chromium' }
        node tests/sdk.mjs --browser $browsers
        node tests/browser.mjs
    } else {
        node tests/sdk.mjs
    }
} finally {
    Pop-Location
    $env:Path = $oldPath
    $env:BLOOD_CC = $oldCC
    $env:BLOOD_NO_VERDICT_CACHE = $oldCache
}
