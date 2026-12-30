#requires -Version 7.4
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
Push-Location "$PSScriptRoot\.."
try {
    $null = New-Item -ItemType Directory -Path 'dist' -Force
    $version = (Get-Content package.json -Raw | ConvertFrom-Json).version
    foreach ($package in 'cli','client') {
        if ((Get-Content "packages/$package/package.json" -Raw | ConvertFrom-Json).version -ne $version) {
            throw "Version mismatch: $package"
        }
    }
    $kit = 'dist/sdk'
    $null = New-Item -ItemType Directory -Force -Path "$kit/bridge","$kit/template/host","$kit/icons"
    Copy-Item -Path 'assets/icon*.png' -Destination "$kit/icons"
    Copy-Item -LiteralPath 'packages/cli/package.json','packages/cli/cli.mjs','packages/cli/project.mjs','packages/cli/receipts.mjs','packages/cli/README.md','tools/register.ps1','LICENSE' -Destination $kit
    Copy-Item -Path 'lib/bridge/*.blood' -Destination "$kit/bridge"
    Copy-Item -LiteralPath 'packages/cli/template/workspace.blood','packages/cli/template/worker.js' -Destination "$kit/template"
    Copy-Item -Path 'packages/cli/template/host/*.blood' -Destination "$kit/template/host"
    Copy-Item -LiteralPath 'packages/client/recovery.js','packages/client/recovery.d.ts' -Destination $kit
    Copy-Item -LiteralPath 'packages/client/index.js' -Destination "$kit/client.js"
    Copy-Item -LiteralPath 'packages/client/index.d.ts' -Destination "$kit/client.d.ts"
    npm pack ./dist/sdk --pack-destination ./dist --silent
    npm pack ./packages/client --pack-destination ./dist --silent
    $artifacts = @(
        "dist/bloodbridge-cli-$version.tgz", "dist/bloodbridge-client-$version.tgz",
        'packages/cli/README.md', 'docs/DEVELOPERS.md', 'LICENSE'
    )
    Compress-Archive -LiteralPath $artifacts -DestinationPath "dist/BloodBridge-SDK-$version-win-x64.zip" -Force
} finally { Pop-Location }
