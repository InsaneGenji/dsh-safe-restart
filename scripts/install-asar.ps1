# install-asar.ps1
# Swap a prepared patched app.asar into place, either immediately (DSH already gone)
# or queued: wait for DSH to exit, then swap and optionally relaunch it.
#
# ASCII only: Windows PowerShell 5.1 misreads BOM-less UTF-8 CJK.
param(
  [string]$Resources = 'D:\Software\DeepSeek Harness\resources',
  [string]$Staged = "$env:LOCALAPPDATA\dsh-safe-restart\staged\app.asar",
  [string]$StatePath = "$env:LOCALAPPDATA\dsh-safe-restart\staged\install-state.json",
  [string]$Exe = 'D:\Software\DeepSeek Harness\DeepSeek Harness.exe',
  [string]$ProcessName = 'DeepSeek Harness',
  [int]$WaitSeconds = 900,
  [switch]$NoRelaunch
)

$ErrorActionPreference = 'Continue'
$asar = Join-Path $Resources 'app.asar'
$script:Token = [guid]::NewGuid().ToString()

function Write-State([string]$phase, [string]$detail) {
  $obj = [ordered]@{
    updated_at = (Get-Date).ToUniversalTime().ToString('o')
    pid        = $PID
    token      = $script:Token
    phase      = $phase
    detail     = $detail
    resources  = $Resources
    staged     = $Staged
  }
  try {
    $json = $obj | ConvertTo-Json -Compress
    Set-Content -LiteralPath $StatePath -Value $json -Encoding utf8 -Force
  } catch {}
}

function Log([string]$m) {
  Write-Host $m
  try {
    $line = (Get-Date).ToUniversalTime().ToString('o') + ' [' + $script:Token + '] ' + $m
    Add-Content -LiteralPath ($StatePath + '.log') -Value $line -Encoding utf8
  } catch {}
}

function DshRunning() {
  return [bool](Get-Process -Name $ProcessName -ErrorAction SilentlyContinue)
}

function CanSwap() {
  if (-not (Test-Path $asar)) { return $false }
  $probe = $asar + '.probe-' + $PID
  try {
    Rename-Item -LiteralPath $asar -NewName (Split-Path $probe -Leaf) -ErrorAction Stop
  } catch {
    return $false
  }
  try {
    Rename-Item -LiteralPath $probe -NewName 'app.asar' -ErrorAction Stop
    return $true
  } catch {
    Log ('probe restore failed, asar left as ' + $probe)
    return $false
  }
}

Write-State 'starting' ''

if (-not (Test-Path $Staged)) {
  Log ('staged archive missing: ' + $Staged)
  Write-State 'failed' 'staged archive missing'
  exit 3
}
if (-not (Test-Path $asar)) {
  Log ('app.asar missing: ' + $asar)
  Write-State 'failed' 'app.asar missing'
  exit 4
}

# 1) queue: wait for the host to let go of the archive
$deadline = (Get-Date).AddSeconds($WaitSeconds)
$waited = $false
while (((Get-Date) -lt $deadline) -and (DshRunning)) {
  if (-not $waited) { Write-State 'waiting_for_quit' 'DeepSeek Harness is running'; $waited = $true }
  Start-Sleep -Milliseconds 800
}
if (DshRunning) {
  Log ('DSH still running after ' + $WaitSeconds + 's; giving up without touching anything')
  Write-State 'timeout' ('host still running after ' + $WaitSeconds + 's')
  exit 2
}

# 2) the process list can lag behind the lock release; poll the real thing
Write-State 'waiting_for_unlock' ''
$unlockDeadline = (Get-Date).AddSeconds(120)
while (((Get-Date) -lt $unlockDeadline) -and -not (CanSwap)) {
  Start-Sleep -Milliseconds 500
}
if (-not (CanSwap)) {
  Log 'app.asar is still locked after DSH exited; nothing was changed'
  Write-State 'failed' 'app.asar still locked'
  exit 5
}

# 3) backup, then swap
$bak = $asar + '.bak-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
try {
  Copy-Item -LiteralPath $asar -Destination $bak -Force -ErrorAction Stop
  Log ('backup: ' + $bak)
} catch {
  Log ('backup failed, aborting: ' + $_.Exception.Message)
  Write-State 'failed' ('backup failed: ' + $_.Exception.Message)
  exit 6
}

Write-State 'swapping' ''
$swap = $asar + '.dsh-safe-restart.tmp'
try {
  Copy-Item -LiteralPath $Staged -Destination $swap -Force -ErrorAction Stop
  Move-Item -LiteralPath $swap -Destination $asar -Force -ErrorAction Stop
  Log ('installed: ' + $asar)
} catch {
  Log ('install failed: ' + $_.Exception.Message)
  try { Remove-Item -LiteralPath $swap -Force -ErrorAction SilentlyContinue } catch {}
  Write-State 'failed' ('install failed: ' + $_.Exception.Message)
  exit 7
}
try { Remove-Item -LiteralPath $Staged -Force -ErrorAction SilentlyContinue } catch {}

# 4) relaunch so the tray item shows up immediately
#
# NOTE: this script is launched via WMI, so it runs in Session 0 (service session)
# with no interactive desktop. Starting a GUI app from Session 0 is silently
# swallowed - no error, no success, not even a "relaunch failed" line in the log.
# So try several approaches, most reliable first:
#   1. let explorer.exe launch it (explorer lives in the user session)
#   2. one-shot schtasks run as the logged-on user, interactive
#   3. plain Start-Process (works when this script runs inside a user session)
if (-not $NoRelaunch -and (Test-Path $Exe)) {
  # Remember the PIDs that existed before we try to start anything. A "success"
  # only counts when a PID shows up that was not in this set - checking the
  # process NAME alone is wrong: while the old process is still dying, the name
  # query keeps returning true and the script reports success without ever
  # having started a new instance.
  $before = @(Get-Process -Name $ProcessName -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
  Log ('before relaunch PIDs: [' + ($before -join ',') + ']')

  # give the old process a moment to actually disappear (children included)
  for ($i = 0; $i -lt 20; $i++) {
    if (@(Get-Process -Name $ProcessName -ErrorAction SilentlyContinue).Count -eq 0) { break }
    Start-Sleep -Milliseconds 1000
  }
  $left = @(Get-Process -Name $ProcessName -ErrorAction SilentlyContinue)
  if ($left.Count -gt 0) { Log ('warn: ' + $left.Count + ' DSH process(es) still present after 20s: [' + (($left | ForEach-Object { $_.Id }) -join ',') + ']') }

  function Test-NewPid {
    $now = @(Get-Process -Name $ProcessName -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
    $fresh = @($now | Where-Object { $before -notcontains $_ })
    return ($fresh.Count -gt 0)
  }

  $launched = $false

  try {
    Start-Process -FilePath "$env:WINDIR\explorer.exe" -ArgumentList ('"' + $Exe + '"')
    for ($i = 0; $i -lt 15; $i++) {
      Start-Sleep -Milliseconds 1000
      if (Test-NewPid) { $launched = $true; break }
    }
    Log ('via explorer: ' + $launched)
  } catch {
    Log ('explorer relaunch failed: ' + $_.Exception.Message)
  }

  if (-not $launched) {
    try {
      $taskName = 'DSH-Relaunch-' + $PID
      $action = '"' + $Exe + '"'
      schtasks /create /tn $taskName /tr $action /sc once /st 00:00 /f /it 2>&1 | ForEach-Object { Log ('  schtasks: ' + $_) }
      schtasks /run /tn $taskName 2>&1 | ForEach-Object { Log ('  schtasks run: ' + $_) }
      for ($i = 0; $i -lt 15; $i++) {
        Start-Sleep -Milliseconds 1000
        if (Test-NewPid) { $launched = $true; break }
      }
      schtasks /delete /tn $taskName /f 2>&1 | ForEach-Object { Log ('  schtasks del: ' + $_) }
      Log ('via schtasks: ' + $launched)
    } catch {
      Log ('schtasks relaunch failed: ' + $_.Exception.Message)
    }
  }

  if (-not $launched) {
    try {
      Start-Process -FilePath $Exe
      for ($i = 0; $i -lt 15; $i++) {
        Start-Sleep -Milliseconds 1000
        if (Test-NewPid) { $launched = $true; break }
      }
      Log ('via Start-Process: ' + $launched)
    } catch {
      Log ('Start-Process relaunch failed: ' + $_.Exception.Message)
    }
  }

  if ($launched) { Log 'DSH relaunched' } else { Log 'DSH relaunch SKIPPED - open DSH manually' }
}
Write-State 'done' ''
Log 'done'
exit 0
