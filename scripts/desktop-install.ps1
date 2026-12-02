# Installs the packaged AdsBrowser app for the current Windows user. Idempotent; safe to re-run to update.
#   npm run desktop:build   (once, produces dist-desktop\AdsBrowser-win32-x64)
#   npm run desktop:install
#
# - Program files go to %LOCALAPPDATA%\Programs\AdsBrowser (per-user: no admin rights needed).
# - Creates/refreshes a Desktop shortcut and a Start Menu shortcut that point at the INSTALLED exe.
# - Writes Uninstall-AdsBrowser.ps1 next to the exe (removes shortcuts + program files).
# - NEVER touches your data in %APPDATA%\AdsBrowser (profiles, master-password store, logs).
# - Refuses to run while AdsBrowser is open (it will not close your app for you).
param([string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\AdsBrowser'))
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$src = Join-Path $root 'dist-desktop\AdsBrowser-win32-x64'
$srcExe = Join-Path $src 'AdsBrowser.exe'
if (-not (Test-Path -LiteralPath $srcExe)) { Write-Error "Not packaged yet: run 'npm run desktop:build' first ($srcExe missing)."; exit 2 }

$running = Get-Process -Name 'AdsBrowser' -ErrorAction SilentlyContinue
if ($running) { Write-Error "AdsBrowser is running (PID $(($running | Select-Object -First 1).Id)). Close it (File > Quit) and run this again."; exit 3 }

# Only ever mirror into a folder that is clearly ours.
$full = [IO.Path]::GetFullPath($InstallDir)
if ((Split-Path -Leaf $full) -ne 'AdsBrowser') { Write-Error "Refusing to install into '$full': the folder name must be 'AdsBrowser'."; exit 2 }

Write-Output "Installing to $full ..."
New-Item -ItemType Directory -Force -Path $full | Out-Null
$null = & robocopy $src $full /MIR /R:2 /W:1 /NFL /NDL /NJH /NJS /NP
if ($LASTEXITCODE -ge 8) { Write-Error "robocopy failed with exit code $LASTEXITCODE"; exit 4 }

$exe = Join-Path $full 'AdsBrowser.exe'
$h1 = (Get-FileHash -LiteralPath $srcExe -Algorithm SHA256).Hash
$h2 = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash
if ($h1 -ne $h2) { Write-Error 'Installed exe does not match the packaged exe (hash mismatch).'; exit 5 }

$uninstall = @'
# Removes AdsBrowser program files and shortcuts for the current user.
# Your data (%APPDATA%\AdsBrowser: profiles, encrypted store, logs) is KEPT unless you pass -RemoveData.
param([switch]$RemoveData)
$ErrorActionPreference = 'Stop'
if (Get-Process -Name 'AdsBrowser' -ErrorAction SilentlyContinue) { Write-Error 'AdsBrowser is running: quit it first.'; exit 3 }
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
foreach ($lnk in @((Join-Path ([Environment]::GetFolderPath('Desktop')) 'AdsBrowser.lnk'), (Join-Path ([Environment]::GetFolderPath('Programs')) 'AdsBrowser.lnk'))) {
  if (Test-Path -LiteralPath $lnk) { Remove-Item -LiteralPath $lnk -Force; Write-Output "removed $lnk" }
}
if ($RemoveData) {
  $data = Join-Path $env:APPDATA 'AdsBrowser'
  $ans = Read-Host "Delete ALL AdsBrowser data in $data (profiles, master-password store)? This cannot be undone. Type DELETE to confirm"
  if ($ans -ceq 'DELETE' -and (Test-Path -LiteralPath $data)) { Remove-Item -LiteralPath $data -Recurse -Force; Write-Output "removed $data" } else { Write-Output 'data kept' }
}
Start-Process -FilePath 'powershell.exe' -WindowStyle Hidden -ArgumentList '-NoProfile','-Command',"Start-Sleep 2; Remove-Item -LiteralPath '$dir' -Recurse -Force"
Write-Output "program files at $dir are being removed"
'@
Set-Content -LiteralPath (Join-Path $full 'Uninstall-AdsBrowser.ps1') -Value $uninstall -Encoding UTF8

$ws = New-Object -ComObject WScript.Shell
$made = @()
foreach ($dir in @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs'))) {
  if (-not $dir -or -not (Test-Path -LiteralPath $dir)) { continue }
  $lnk = Join-Path $dir 'AdsBrowser.lnk'
  $s = $ws.CreateShortcut($lnk)
  $s.TargetPath = $exe
  $s.WorkingDirectory = $full
  $s.IconLocation = "$exe,0"
  $s.Description = 'AdsBrowser'
  $s.WindowStyle = 1
  $s.Save()
  $made += $lnk
}
Write-Output "installed: $exe"
$made | ForEach-Object { Write-Output "shortcut:  $_" }
Write-Output 'your data in %APPDATA%\AdsBrowser was not touched'
