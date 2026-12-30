#requires -Version 7.0
$ErrorActionPreference = 'Stop'
$script = "$PSScriptRoot\..\tools\register.ps1"
$id = [guid]::NewGuid().ToString()
$base = 'HKCU:\Software\BloodBridgeTest'
$existed = Test-Path -LiteralPath $base
$testKey = "$base\$id"
$temp = (Get-Item -LiteralPath ([IO.Path]::GetTempPath())).FullName
$dir = Join-Path $temp "Blood Bridge $id"
$options = @{
    Browser = 'all'
    RegistryPrefix = "Software\BloodBridgeTest\$id"
    ManifestDir = "$dir\native manifests"
    HostName = 'test.bridge'
    HostPath = "$dir\Host App.exe"
    ChromiumId = 'abcdefghijklmnopabcdefghijklmnop'
    FirefoxId = 'test@example.invalid'
}

function Assert-Condition($ok, $reason) { if (!$ok) { throw $reason } }
function Assert-Rejected([scriptblock]$operation, $expected) {
    try { $null = & $operation }
    catch { if ($_.Exception.Message -like $expected) { return }; throw }
    throw "Expected failure: $expected"
}
Assert-Condition (!(Test-Path -LiteralPath $testKey) -and !(Test-Path -LiteralPath $dir)) 'Unexpected test collision'
try {
    $null = New-Item -ItemType Directory -Path $dir
    $defaults = @{ Browser='all'; RegistryPrefix=$options.RegistryPrefix; ManifestDir=$options.ManifestDir }
    $preview = & $script @defaults -Action register -DryRun
    $braveOnly = $options.Clone()
    $braveOnly.Browser='brave'
    $bravePlan = & $script @braveOnly -Action register -DryRun
    Assert-Condition ($bravePlan.Contains('\Chromium\NativeMessagingHosts\test.bridge')) 'Brave failed to use Chromium native messaging'
    $braveOnly.Browser='edge,brave,chromium,firefox'
    $subset = & $script @braveOnly -Action register -DryRun
    Assert-Condition ($subset.Count -eq 3) 'Brave and Chromium must share one host registration'
    Assert-Condition ($preview.Count -eq 8) 'Expected two bundled hosts per physical registration path'
    $null = & $script @options -Action register -DryRun
    Assert-Condition (!(Test-Path -LiteralPath $testKey) -and !(Test-Path -LiteralPath $options.ManifestDir)) 'Dry run wrote data'
    Assert-Rejected { & $script @options -Action register } 'Missing native host*'
    # Registration only. No executables are launched by this test.
    $demo = "$PSScriptRoot\..\dist\BloodBridgeDemo.exe"
    if ((Test-Path -LiteralPath $demo) -and (Test-Path -LiteralPath "$PSScriptRoot\..\dist\BloodBridgeNotes.exe")) {
        foreach ($action in 'register','verify','unregister') { $null = & $script @defaults -Action $action }
        Copy-Item -LiteralPath $demo -Destination $options.HostPath
        $fixture = 'both bundled hosts and custom demo copy'
    } else {
        [IO.File]::WriteAllBytes($options.HostPath, @())
        $fixture = 'empty custom host fixture, bundled hosts preview only'
    }
    # The second browser cannot create its directory. A failed batch must leave no partial registration.
    $bad = $options.Clone()
    $bad.HostName = 'test.batch'
    $bad.ManifestDir = Join-Path $dir 'blocked'
    $null = New-Item -ItemType Directory -Path $bad.ManifestDir
    [IO.File]::WriteAllText((Join-Path $bad.ManifestDir 'edge'), 'unrelated')
    Assert-Rejected { & $script @bad -Action register } '*'
    Assert-Condition (!(Test-Path -LiteralPath "$testKey\Google\Chrome\NativeMessagingHosts\test.batch")) 'Batch left a Chrome registry entry'
    Assert-Condition (!(Test-Path -LiteralPath "$($bad.ManifestDir)\chrome\test.batch.json")) 'Batch left a Chrome manifest'
    Assert-Condition ([IO.File]::ReadAllText((Join-Path $bad.ManifestDir 'edge')) -ceq 'unrelated') 'Foreign file changed'
    $null = & $script @options -Action register
    $null = & $script @options -Action register
    $null = & $script @options -Action verify
    $vendors = @{chrome='Google\Chrome'; chromium='Chromium'; edge='Microsoft\Edge'; firefox='Mozilla'}
    foreach ($browser in $vendors.Keys) {
        $key = "$testKey\$($vendors[$browser])\NativeMessagingHosts\test.bridge"
        $file = "$($options.ManifestDir)\$browser\test.bridge.json"
        Assert-Condition ((Get-Item -LiteralPath $key).GetValue('') -ceq $file) "Incorrect path for $browser"
        $manifest = Get-Content -Raw -LiteralPath $file | ConvertFrom-Json
        Assert-Condition ($manifest.path -ceq $options.HostPath -and $manifest.name -ceq 'test.bridge' -and $manifest.type -eq 'stdio') 'Host mismatch'
        if ($browser -eq 'firefox') {
            Assert-Condition ($manifest.allowed_extensions.Count -eq 1 -and $manifest.allowed_extensions[0] -ceq $options.FirefoxId -and !$manifest.allowed_origins) 'Firefox ID mismatch'
        } else {
            Assert-Condition ($manifest.allowed_origins.Count -eq 1 -and $manifest.allowed_origins[0] -ceq "chrome-extension://$($options.ChromiumId)/" -and !$manifest.allowed_extensions) 'Origin mismatch'
        }
    }
    $two = $options.Clone()
    $two.EdgeId = 'dddddddddddddddddddddddddddddddd'
    Assert-Rejected { & $script @two -Action verify } '*ID changed*'
    $null = & $script @two -Action register
    $null = & $script @two -Action verify
    foreach ($name in 'chrome','edge','chromium') {
        $manifestPath = "$($two.ManifestDir)\$name\test.bridge.json"
        $raw = [IO.File]::ReadAllText($manifestPath)
        $permitted = ($raw | ConvertFrom-Json).allowed_origins
        Assert-Condition ($permitted.Count -eq 2 -and $permitted[0] -ceq "chrome-extension://$($two.ChromiumId)/" -and
            $permitted[1] -ceq "chrome-extension://$($two.EdgeId)/") "Wrong dual ID manifest for $name"
        try {
            [IO.File]::WriteAllText($manifestPath, $raw.Replace($two.EdgeId, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'))
            Assert-Rejected { & $script @two -Action register } 'Foreign or changed*'
        } finally { [IO.File]::WriteAllText($manifestPath, $raw) }
    }
    $null = & $script @options -Action register
    $null = & $script @options -Action verify
    'PASS added, verified, protected and retired an independent Edge store ID'
    # Upgrade a registration made before the per-extension ownership marker.
    $oldKey = "$testKey\Google\Chrome\NativeMessagingHosts\test.bridge"
    Set-ItemProperty -LiteralPath $oldKey -Name BloodBridgeOwner -Value 'v1'
    $null = & $script @options -Action register
    Assert-Condition ((Get-Item -LiteralPath $oldKey).GetValue('BloodBridgeOwner') -ceq "v2:$($options.ChromiumId)") 'Legacy registration not migrated'
    $rotated = $options.Clone()
    $rotated.ChromiumId = 'pppppppppppppppppppppppppppppppp'
    $rotated.FirefoxId = 'rotated@example.invalid'
    Assert-Rejected { & $script @rotated -Action verify } '*'
    $null = & $script @rotated -Action register
    $null = & $script @rotated -Action verify
    Assert-Condition ((Get-Content -Raw -LiteralPath "$($options.ManifestDir)\firefox\test.bridge.json" | ConvertFrom-Json).allowed_extensions[0] -ceq $rotated.FirefoxId) 'Firefox registration did not update'
    $null = & $script @options -Action unregister
    $null = & $script @options -Action register
    $case = $options.Clone()
    $case.HostPath = $case.HostPath.ToUpperInvariant()
    $case.ManifestDir = $case.ManifestDir.ToUpperInvariant()
    $null = & $script @case -Action verify
    $original = [IO.File]::ReadAllText($file)
    # Cleaning the generated dist folder must not strand our own registry keys.
    [IO.File]::Delete($file)
    Assert-Rejected { & $script @options -Action verify } '*manifest*'
    $null = & $script @options -Action register
    Assert-Condition ([IO.File]::ReadAllText($file) -ceq $original) 'Missing manifest not restored'
    [IO.File]::Delete($file)
    $null = & $script @options -Action unregister
    Assert-Condition (!(Test-Path -LiteralPath $key)) 'Owned key stranded after cleaning dist'
    $null = & $script @options -Action register
    [IO.File]::WriteAllText($file,'{}')
    foreach ($action in 'verify','register','unregister') {
        Assert-Rejected { & $script @options -Action $action } 'Foreign or changed*'
    }
    Assert-Condition ([IO.File]::ReadAllText($file) -ceq '{}') 'Changed manifest overwritten'
    [IO.File]::WriteAllText($file,$original)
    Set-Item -LiteralPath $key -Value 'foreign.json'
    Assert-Rejected { & $script @options -Action unregister } 'Foreign or changed*'
    Assert-Condition ((Get-Item -LiteralPath $key).GetValue('') -ceq 'foreign.json') 'Foreign default removed'
    Set-Item -LiteralPath $key -Value $file
    $null = & $script @options -Action verify
    # Changing a real authorization field behind the CLI must still fail.
    $changed = $original.Replace($options.ChromiumId,$rotated.ChromiumId).Replace($options.FirefoxId,$rotated.FirefoxId)
    [IO.File]::WriteAllText($file,$changed)
    Assert-Rejected { & $script @rotated -Action register } 'Foreign or changed*'
    [IO.File]::WriteAllText($file,$original)
    $null = & $script @options -Action unregister
    $null = & $script @options -Action unregister
    $apostrophe = "$dir\dev's app.exe"
    Copy-Item -LiteralPath $options.HostPath -Destination $apostrophe
    $legacy = $options.Clone()
    $legacy.HostPath = $apostrophe
    $legacy.Browser = 'chrome'
    $null = powershell.exe -NoProfile -NonInteractive -File $script -Action register -Browser chrome -HostName test.bridge -HostPath $apostrophe -ManifestDir $legacy.ManifestDir -RegistryPrefix $legacy.RegistryPrefix -ChromiumId $legacy.ChromiumId -FirefoxId $legacy.FirefoxId
    Assert-Condition ($LASTEXITCODE -eq 0) 'Windows PowerShell registration failed'
    $null = & $script @legacy -Action verify
    $null = & $script @legacy -Action unregister
    Assert-Rejected { & $script @options -Action verify } 'Missing registration*'
    Assert-Condition (!(Get-ChildItem -LiteralPath $options.ManifestDir -Recurse -File)) 'Manifest left behind'
    Assert-Condition (!(Get-ChildItem -LiteralPath $testKey -Recurse | Where-Object PSChildName -eq 'test.bridge')) 'Registry entry left behind'
} finally {
    if ((Test-Path -LiteralPath $testKey) -and (Get-Item -LiteralPath $testKey).Name -eq "HKEY_CURRENT_USER\Software\BloodBridgeTest\$id") {
        Remove-Item -LiteralPath $testKey -Recurse -Force
    }
    if (!$existed -and (Test-Path -LiteralPath $base)) {
        $parent = Get-Item -LiteralPath $base
        if (!$parent.SubKeyCount -and !$parent.ValueCount) { [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKey('Software\BloodBridgeTest') }
    }
    if ((Test-Path -LiteralPath $dir) -and (Resolve-Path -LiteralPath $dir).ProviderPath -eq (Join-Path $temp "Blood Bridge $id")) {
        Remove-Item -LiteralPath $dir -Recurse -Force
    }
}
Assert-Condition (!(Test-Path -LiteralPath $testKey) -and !(Test-Path -LiteralPath $dir)) 'Test teardown failed'
"PASS Windows registration for five browsers across four isolated HKCU paths, conflict protection and teardown ($fixture)"
