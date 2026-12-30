#requires -Version 7.4
[CmdletBinding()]
param([string]$BloodDM = '')

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$oldPath = $env:Path
$oldCC = $env:BLOOD_CC
Push-Location $PSScriptRoot
try {
    $env:Path = "$env:ProgramFiles\LLVM\bin;$env:Path"
    if (!$env:BLOOD_CC) { $env:BLOOD_CC = 'clang' }
    $null = New-Item -ItemType Directory -Force -Path dist
    blood build notes.main -o dist/BloodBridgeNotes.exe
    blood build demo.main -o dist/BloodBridgeDemo.exe
    node extensions/build.mjs
    & "$PSScriptRoot\tools\build-sdk.ps1"
    if ($BloodDM -and (Test-Path -LiteralPath $BloodDM -PathType Leaf)) {
        if (!(Test-Path -LiteralPath 'dist/BloodDM.exe')) {
            Copy-Item -LiteralPath $BloodDM -Destination 'dist/BloodDM.exe'
        } elseif ((Get-FileHash -LiteralPath $BloodDM).Hash -ne (Get-FileHash -LiteralPath 'dist/BloodDM.exe').Hash) {
            throw 'Different BloodDM.exe already in dist. Move it aside to use the specified executable.'
        }
    }
    if (!(Test-Path -LiteralPath 'dist/BloodDM.exe')) {
        Write-Warning 'Downloads need BloodDM.exe in dist or an absolute BLOODBRIDGE_DM path.'
    }
} finally {
    Pop-Location
    $env:Path = $oldPath
    $env:BLOOD_CC = $oldCC
}
