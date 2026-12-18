<#
.SYNOPSIS
Reclaim disk space in priority order. Preview with .\cleanup.ps1 -WhatIf.
.DESCRIPTION
1. Remove files older than seven days from standard Windows temp folders.
2. Clear disk caches for closed Chrome, Edge, Brave and Firefox profiles.
3. Report up to five large desktop programs with stale executable access dates.
Run as the target user. Locked or inaccessible files may remain. No uninstall
commands are invoked. Browser caches will be rebuilt on subsequent visits.
#>
[CmdletBinding(SupportsShouldProcess)]
param(
    [ValidateRange(1,3650)][int]$TempDays = 7,
    [ValidateRange(1,3650)][int]$UnusedDays = 90
)

# Reject junctions and symbolic links anywhere in the path.
function Test-PlainDirectory([string]$Path) {
    try {
        $dir = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
        if ($dir -isnot [System.IO.DirectoryInfo]) { return $false }
        while ($dir) {
            if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { return $false }
            $dir = $dir.Parent
        }
        return $true
    } catch { return $false }
}

function Clear-OldFiles {
    [CmdletBinding(SupportsShouldProcess)]
    param([string]$Path, [datetime]$Before, [string]$Browser)
    if (!(Test-PlainDirectory $Path)) { return }
    if (!$PSCmdlet.ShouldProcess($Path, "Delete files modified before $Before")) { return }
    $pending = New-Object 'System.Collections.Generic.Stack[string]'
    $pending.Push($Path)
    $bytes = 0L
    $skipped = 0
    while ($pending.Count) {
        $folder = $pending.Pop()
        if ($Browser -and (Get-Process -Name $Browser -ErrorAction SilentlyContinue)) {
            Write-Warning "$Browser is running. Stopping cache cleanup."
            break
        }
        if (!(Test-PlainDirectory $folder)) { continue }
        try {
            foreach ($item in (Get-ChildItem -LiteralPath $folder -Force -ErrorAction Stop)) {
                if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
                if ($item.PSIsContainer) {
                    $pending.Push($item.FullName)
                } elseif ($item.LastWriteTime -lt $Before) {
                    try {
                        $size = $item.Length
                        [IO.File]::Delete($item.FullName)
                        $bytes += $size
                    } catch { $skipped++ }
                }
            }
        } catch { $skipped++ }
    }
    Write-Host ("{0} - removed {1:N1} MiB, {2} errors" -f $Path, ($bytes / 1MB), $skipped)
}

function Get-ProgramExecutables([string]$Path) {
    foreach ($entry in (Get-ChildItem -LiteralPath $Path -Force -ErrorAction Stop)) {
        if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
        if ($entry.PSIsContainer) { Get-ProgramExecutables $entry.FullName }
        elseif ($entry.Extension -eq '.exe') { $entry }
    }
}

function Get-StalePrograms([datetime]$Before) {
    $keys = @(
        'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*'
        'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
        'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*'
    )
    foreach ($app in (Get-ItemProperty -Path $keys -ErrorAction SilentlyContinue)) {
        if (!$app.DisplayName -or !$app.InstallLocation -or !$app.UninstallString -or
            $app.SystemComponent -eq 1 -or $app.ParentKeyName -or
            $app.ReleaseType -match 'Update|Hotfix' -or !($app.EstimatedSize -gt 0)) { continue }
        $path = $app.InstallLocation.Trim(' ', '"')
        if ($path -notmatch '^[A-Za-z]:\\.+' -or !(Test-PlainDirectory $path)) { continue }
        try {
            # Read metadata only. Skip incomplete inventories.
            $latest = Get-ProgramExecutables $path |
                Sort-Object LastAccessTime -Descending | Select-Object -First 1
            if ($latest -and $latest.LastAccessTime -lt $Before) {
                [pscustomobject]@{
                    Program = $app.DisplayName
                    SizeKiB = [long]$app.EstimatedSize
                    LastExeAccess = $latest.LastAccessTime
                    Location = $path
                }
            }
        } catch { continue }
    }
}

Write-Host '1. Old temporary files'
$cutoff = (Get-Date).AddDays(-$TempDays)
Clear-OldFiles (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Temp') $cutoff
Clear-OldFiles (Join-Path ([Environment]::GetFolderPath('Windows')) 'Temp') $cutoff

Write-Host '2. Browser disk caches'
$roots = [ordered]@{
    chrome = 'Google\Chrome\User Data'
    msedge = 'Microsoft\Edge\User Data'
    brave = 'BraveSoftware\Brave-Browser\User Data'
    firefox = 'Mozilla\Firefox\Profiles'
}
foreach ($name in $roots.Keys) {
    $root = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) $roots[$name]
    if (!(Test-PlainDirectory $root)) { continue }
    if (Get-Process -Name $name -ErrorAction SilentlyContinue) {
        Write-Warning "Skipping $name while it is running."
        continue
    }
    foreach ($profile in (Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue)) {
        if ($name -eq 'firefox') {
            $caches = @('cache2')
        } elseif ($profile.Name -match '^(Default|Profile [0-9]+)$') {
            $caches = @('Cache','Code Cache','GPUCache')
        } else { continue }
        foreach ($cache in $caches) {
            Clear-OldFiles (Join-Path $profile.FullName $cache) ([datetime]::MaxValue) $name
        }
    }
}

Write-Host "3. Largest possible uninstall candidates ($UnusedDays days without recorded EXE access)"
Write-Warning 'File access can be disabled, delayed or caused by scanners. Verify usage manually. Sizes are estimates. Programs missing size, location or executable data are omitted.'
$results = @(Get-StalePrograms (Get-Date).AddDays(-$UnusedDays) |
    Sort-Object SizeKiB -Descending |
    Group-Object Location | ForEach-Object { $_.Group[0] } |
    Sort-Object SizeKiB -Descending | Select-Object -First 5)
if (!$results) { Write-Host 'No qualifying programs found.' }
$results | Select-Object Program, @{Name='EstimatedMiB';Expression={[math]::Round($_.SizeKiB / 1024, 1)}}, LastExeAccess, Location
