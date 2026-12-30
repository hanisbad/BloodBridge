#requires -Version 5.1
[CmdletBinding()]
param(
    [string]$Browser = 'chrome',
    [ValidateSet('register','verify','unregister')]
    [string]$Action = 'verify',
    [switch]$DryRun,
    [string]$ManifestDir,
    [ValidatePattern('^Software(\\[a-zA-Z0-9 _-]+)*$')]
    [string]$RegistryPrefix = 'Software',
    [string]$HostName,
    [string]$HostPath,
    [string]$ChromiumId,
    [string]$EdgeId,
    [string]$FirefoxId
)

$ErrorActionPreference = 'Stop'
if (!$ManifestDir) { $ManifestDir = "$PSScriptRoot\..\dist\manifests" }
if ([Environment]::OSVersion.Platform -ne 'Win32NT') { throw 'Registration requires Windows.' }
if (!$HostName -or !$PSBoundParameters.ContainsKey("ChromiumId") -or !$PSBoundParameters.ContainsKey("FirefoxId")) {
    $identity = Get-Content -Raw -LiteralPath "$PSScriptRoot\..\identity.json" | ConvertFrom-Json
}
if (!$PSBoundParameters.ContainsKey("ChromiumId")) { $ChromiumId = $identity.chromium }
if (!$PSBoundParameters.ContainsKey("FirefoxId")) { $FirefoxId = $identity.firefox }
if ($ChromiumId -cnotmatch '^[a-p]{32}\z') { throw 'Invalid Chromium extension ID.' }
$origins = @($ChromiumId)
if ($PSBoundParameters.ContainsKey('EdgeId')) {
    if ($EdgeId -cnotmatch '^[a-p]{32}\z' -or $EdgeId -ceq $ChromiumId) { throw 'Invalid or duplicate Edge extension ID.' }
    $origins += $EdgeId
}
if ($FirefoxId -notmatch '^([a-z0-9._+-]+@[a-z0-9._-]+|\{[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\})\z') {
    throw 'Invalid Firefox extension ID.'
}
if ($HostName -or $HostPath) {
    if (!$HostName -or !$HostPath) { throw 'Specify both -HostName and -HostPath.' }
    $hosts = @{ $HostName = $HostPath }
} else {
    $hosts = [ordered]@{
        $identity.demo  = "$PSScriptRoot\..\dist\BloodBridgeDemo.exe"
        $identity.notes = "$PSScriptRoot\..\dist\BloodBridgeNotes.exe"
    }
}

$vendors = [ordered]@{
    chrome   = 'Google\Chrome'
    edge     = 'Microsoft\Edge'
    chromium = 'Chromium'
    firefox  = 'Mozilla'
}
$Browser = $Browser.ToLowerInvariant()
# Brave on Windows reads the Chromium native host registry path. Register
# that path only once, including when both browser names are selected.
if ($Browser -eq 'all') {
    $browsers = $vendors.Keys
} else {
    $browsers = @()
    foreach ($targetName in $Browser.Split(',')) {
        $target = $targetName.Trim()
        if ($target -eq 'brave') { $target = 'chromium' }
        if (!$vendors.Contains($target)) { throw "Invalid browser selection: $Browser" }
        if ($target -notin $browsers) { $browsers += $target }
    }
}
$root = [Microsoft.Win32.Registry]::CurrentUser
$marker = 'BloodBridgeOwner'
$ManifestDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($ManifestDir)

function Test-OwnedHostKey($Key, $File) {
    return ($Key -and $Key.GetValue($marker) -cmatch '^(v1|v2:.+)\z' -and $Key.GetValue('') -ieq $File -and
        $Key.GetValueKind('') -eq 'String' -and $Key.ValueCount -eq 2 -and !$Key.SubKeyCount)
}

# Store the previously authorized ID independently so a new ID can replace
# it without accepting a manually edited manifest. Compare decoded paths to
# accommodate Windows casing and different JSON escaping in PowerShell 5/7.
function Test-HostManifest($Text, $Manifest, $PreviousId) {
    try { $actual = $Text | ConvertFrom-Json -ErrorAction Stop }
    catch { return $false }
    if ($actual -isnot [pscustomobject] -or $actual.path -isnot [string] -or
        $actual.path -ine $Manifest.path -or $actual.name -cne $Manifest.name -or
        $actual.description -cne $Manifest.description -or $actual.type -cne 'stdio') { return $false }
    if (@($actual.PSObject.Properties).Count -ne 5) { return $false }
    if ($Manifest.Contains('allowed_extensions')) {
        $allowed = $actual.allowed_extensions
        $expected = @($PreviousId)
    } else {
        if ($PreviousId -cnotmatch '^[a-p]{32}(,[a-p]{32})?\z') { return $false }
        $allowed = $actual.allowed_origins
        $expected = @(foreach ($id in $PreviousId.Split(',')) { "chrome-extension://$id/" })
    }
    if ($allowed -isnot [array] -or $allowed.Count -ne $expected.Count) { return $false }
    for ($i = 0; $i -lt $expected.Count; $i++) {
        if ($allowed[$i] -isnot [string] -or $allowed[$i] -cne $expected[$i]) { return $false }
    }
    return $true
}

function Set-HostManifest($Path, $Json) {
    $temp = "$Path.$([guid]::NewGuid()).tmp"
    $backup = "$temp.bak"
    try {
        [IO.File]::WriteAllText($temp, $Json, [Text.UTF8Encoding]::new($false))
        [IO.File]::Replace($temp, $Path, $backup)
    } finally {
        [IO.File]::Delete($temp)
        [IO.File]::Delete($backup)
    }
}

# Validate the entire selection before writing. A cleaned build can lose its
# manifests while the exact, owned HKCU entries still point to their paths.
$plan = foreach ($target in $browsers) {
    foreach ($name in $hosts.Keys) {
        if ($name -cnotmatch '^[a-z0-9_]+(\.[a-z0-9_]+)*\z') { throw "Invalid native host name: $name" }
        $exe = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($hosts[$name])
        if ($Action -ne 'unregister' -and !$DryRun -and ![IO.File]::Exists($exe)) {
            throw "Missing native host: $exe"
        }
        $manifest = [ordered]@{ name = $name; description = "Native host for $name"; path = $exe; type = 'stdio' }
        if ($target -eq 'firefox') { $manifest.allowed_extensions = @($FirefoxId) }
        else { $manifest.allowed_origins = @(foreach ($origin in $origins) { "chrome-extension://$origin/" }) }
        $json = $manifest | ConvertTo-Json -Compress
        $id = if ($target -eq 'firefox') { $FirefoxId } else { $origins -join ',' }
        $oldMarker = $null
        $previous = $id
        $original = $null
        $file = Join-Path (Join-Path $ManifestDir $target) "$name.json"
        $subkey = "$RegistryPrefix\$($vendors[$target])\NativeMessagingHosts\$name"
        $key = $root.OpenSubKey($subkey)
        $exists = $null -ne $key
        $hasFile = [IO.File]::Exists($file)
        try {
            if ($exists) {
                $oldMarker = [string]$key.GetValue($marker)
                if ($oldMarker.StartsWith('v2:')) { $previous = $oldMarker.Substring(3) }
                if ($hasFile) { $original = [IO.File]::ReadAllText($file) }
                if (!(Test-OwnedHostKey $key $file) -or
                    ($hasFile -and !(Test-HostManifest $original $manifest $previous)) -or
                    (!$hasFile -and (Test-Path -LiteralPath $file))) {
                    throw "Foreign or changed registration at HKCU\$subkey. Left untouched."
                }
                if ($Action -eq 'verify' -and $previous -cne $id) { throw "Extension ID changed. Register again for $name" }
                if (!$hasFile -and $Action -eq 'verify') { throw "Missing manifest at $file" }
            } elseif (Test-Path -LiteralPath $file) {
                throw "Unowned manifest at $file. Left untouched."
            } elseif ($Action -eq 'verify') { throw "Missing registration at HKCU\$subkey" }
        } finally { if ($key) { $key.Dispose() } }
        [pscustomobject]@{
            Key = $subkey; File = $file; Json = $json; Exists = $exists; HasFile = $hasFile
            Marker = "v2:$id"; OldMarker = $oldMarker; Original = $original; Changed = $previous -cne $id
        }
    }
}

if ($DryRun) {
    foreach ($item in $plan) { "Would $Action HKCU\$($item.Key) -> $($item.File) $($item.Json)" }
    return
}

if ($Action -eq 'register') {
    # Stage files first. Only roll back the pairs created by this invocation.
    $written = [Collections.Generic.List[object]]::new()
    $added = [Collections.Generic.List[object]]::new()
    $updated = [Collections.Generic.List[object]]::new()
    try {
        foreach ($item in $plan) {
            if ($item.HasFile) { continue }
            $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($item.File))
            $bytes = [Text.Encoding]::UTF8.GetBytes($item.Json)
            $stream = [IO.File]::Open($item.File, 'CreateNew', 'Write')
            try {
                try { $stream.Write($bytes, 0, $bytes.Length) }
                finally { $stream.Dispose() }
            } catch {
                [IO.File]::Delete($item.File)
                throw
            }
            $written.Add($item)
        }
        foreach ($item in $plan) {
            if ($item.Exists) {
                if ($item.OldMarker -ceq $item.Marker) { continue }
                $key = $root.OpenSubKey($item.Key, $true)
                try {
                    if (!(Test-OwnedHostKey $key $item.File) -or $key.GetValue($marker) -cne $item.OldMarker) {
                        throw "Registration conflict at $($item.Key)"
                    }
                    if ($item.Changed -and $item.HasFile) {
                        if ([IO.File]::ReadAllText($item.File) -cne $item.Original) { throw "Changed manifest at $($item.File)" }
                        Set-HostManifest $item.File $item.Json
                    }
                    $updated.Add($item)
                    $key.SetValue($marker, $item.Marker)
                } finally { if ($key) { $key.Dispose() } }
                continue
            }
            $key = $root.CreateSubKey($item.Key)
            try {
                if ($key.ValueCount -or $key.SubKeyCount) { throw "Registration conflict at $($item.Key)" }
                $key.SetValue($marker, $item.Marker)
                $added.Add($item)
                $key.SetValue('', $item.File)
            } finally { $key.Dispose() }
        }
    } catch {
        foreach ($item in $updated) {
            $key = $root.OpenSubKey($item.Key, $true)
            try {
                if (!(Test-OwnedHostKey $key $item.File)) { continue }
                if ($item.Changed -and $item.HasFile -and [IO.File]::ReadAllText($item.File) -ceq $item.Json) {
                    Set-HostManifest $item.File $item.Original
                }
                if ($key.GetValue($marker) -ceq $item.Marker) { $key.SetValue($marker, $item.OldMarker) }
            } finally { if ($key) { $key.Dispose() } }
        }
        foreach ($item in $added) {
            $key = $root.OpenSubKey($item.Key)
            try {
                $owned = (Test-OwnedHostKey $key $item.File) -or
                    ($key -and $key.GetValue($marker) -ceq $item.Marker -and $key.ValueCount -eq 1 -and !$key.SubKeyCount)
            } finally { if ($key) { $key.Dispose() } }
            if ($owned) { $root.DeleteSubKey($item.Key) }
        }
        foreach ($item in $written) {
            if ([IO.File]::Exists($item.File) -and [IO.File]::ReadAllText($item.File) -ceq $item.Json) {
                [IO.File]::Delete($item.File)
            }
        }
        throw
    }
}
foreach ($item in $plan) {
    if ($Action -eq 'unregister' -and $item.Exists) {
        $root.DeleteSubKey($item.Key)
        if ($item.HasFile) { [IO.File]::Delete($item.File) }
    }
    "$Action OK HKCU\$($item.Key) -> $($item.File)"
}
