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
if (-not $NoRelaunch -and (Test-Path $Exe)) {
  try {
    Start-Process -FilePath $Exe
    Log 'DSH relaunched'
  } catch {
    Log ('relaunch failed: ' + $_.Exception.Message)
  }
}
Write-State 'done' ''
Log 'done'
exit 0
