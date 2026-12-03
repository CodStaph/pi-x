<#
.SYNOPSIS
  Kills MSYS/Cygwin login shells a crashed Pi desktop app left behind.

.DESCRIPTION
  Every terminal tab starts a login shell (`bash.exe -l`) inside the packaged
  server's node-pty. A clean quit stops them (`taskkill /T`, and the server's
  kill-on-close job object since 0.7.3), but an app that was force-killed before
  that change — or a shell whose pty was torn down without the process dying —
  survives its parent and keeps holding one console device.

  MSYS refuses to start a new shell once 128 consoles are in use, which surfaces
  as `bash.exe: *** fatal error - console device allocation failure - too many
  consoles in use, max consoles is 128` on every later command. This removes
  only login shells whose parent process no longer exists, so terminal tabs that
  are still open in the app (their parent server is alive) are never touched.
  Pass -DryRun to list them first.

.EXAMPLE
  npm run shells:cleanup
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/cleanup-orphan-shells.ps1 -DryRun
#>
[CmdletBinding()]
param([switch]$DryRun)

$ErrorActionPreference = 'Stop'

$all = @(Get-CimInstance Win32_Process -Filter "Name='bash.exe'")
if ($all.Count -eq 0) {
  Write-Output 'No bash.exe processes; nothing to clean up.'
  return
}

$alive = @{}
foreach ($process in Get-Process) { $alive[[int]$process.Id] = $true }

# Never touch this script's own ancestry (the shell that launched it).
$protected = @{}
$cursor = $PID
while ($cursor -and -not $protected.ContainsKey([int]$cursor)) {
  $protected[[int]$cursor] = $true
  $current = Get-CimInstance Win32_Process -Filter "ProcessId=$cursor" -ErrorAction SilentlyContinue
  if (-not $current) { break }
  $cursor = [int]$current.ParentProcessId
}

$orphans = @($all | Where-Object {
  $_.CommandLine -match '-l\s*$' -and
  -not $alive.ContainsKey([int]$_.ParentProcessId) -and
  -not $protected.ContainsKey([int]$_.ProcessId)
})

Write-Output ('bash.exe processes: {0} (login shells: {1})' -f $all.Count, @($all | Where-Object { $_.CommandLine -match '-l\s*$' }).Count)
if ($orphans.Count -eq 0) {
  Write-Output 'No orphaned login shells found.'
  return
}

Write-Output ('Orphaned login shells: {0}' -f $orphans.Count)
foreach ($orphan in $orphans) {
  Write-Output ('  pid {0}  created {1}  (parent {2} is gone)' -f $orphan.ProcessId, $orphan.CreationDate, $orphan.ParentProcessId)
}
if ($DryRun) {
  Write-Output 'Dry run: nothing killed.'
  return
}

$killed = 0
foreach ($orphan in $orphans) {
  try { Stop-Process -Id $orphan.ProcessId -Force -ErrorAction Stop; $killed++ } catch { }
}
Write-Output ('Killed {0} of {1}.' -f $killed, $orphans.Count)
Write-Output ('bash.exe left: {0}, conhost.exe: {1}' -f @(Get-Process bash -ErrorAction SilentlyContinue).Count, @(Get-Process conhost -ErrorAction SilentlyContinue).Count)
