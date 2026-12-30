#requires -Version 7.4
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
Push-Location "$PSScriptRoot\.."
try {
    & "$PSScriptRoot\build-sdk.ps1"
    $version = (Get-Content package.json -Raw | ConvertFrom-Json).version
    $stage = New-Item -ItemType Directory -Path "dist/preview-$([guid]::NewGuid())"
    $transport = New-Item -ItemType Directory -Path "$stage/transport"
    $files = 'variants.mjs','connection.mjs','socket.js','codec.js','loopback.c','native.c','profile.c',
        'main.blood.txt','package.blood.txt','routing.blood.txt','host.blood.txt','socket.blood.txt'
    foreach ($file in $files) {
        Copy-Item -LiteralPath "research/dual-port/$file" -Destination $transport
    }
    Copy-Item -LiteralPath 'examples/loopback/README.md','examples/loopback/create-preview.mjs',
        'examples/loopback/worker.js','LICENSE',"dist/bloodbridge-cli-$version.tgz" -Destination $stage
    Compress-Archive -Path "$stage/*" -DestinationPath "dist/BloodBridge-Loopback-Preview-$version-win-x64.zip" -Force
    if ($stage.Parent.FullName -eq (Resolve-Path dist).Path -and $stage.Name -match '^preview-[0-9a-f-]{36}$') {
        Remove-Item -LiteralPath $stage.FullName -Recurse -Force
    }
} finally { Pop-Location }
