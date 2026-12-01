# Creates (or refreshes) <Desktop>\AdsBrowser.lnk pointing at the packaged app. Idempotent.
#   npm run desktop:shortcut
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$exe = Join-Path $root 'dist-desktop\AdsBrowser-win32-x64\AdsBrowser.exe'
if (-not (Test-Path -LiteralPath $exe)) { Write-Error "Not packaged yet: run 'npm run desktop:build' first ($exe missing)."; exit 2 }
$desktop = [Environment]::GetFolderPath('Desktop')
if (-not $desktop -or -not (Test-Path -LiteralPath $desktop)) { Write-Error 'Desktop folder could not be resolved.'; exit 2 }
$lnk = Join-Path $desktop 'AdsBrowser.lnk'
$ws = New-Object -ComObject WScript.Shell
$s = $ws.CreateShortcut($lnk)
$s.TargetPath = $exe
$s.WorkingDirectory = Split-Path -Parent $exe
$s.IconLocation = "$exe,0"
$s.Description = 'AdsBrowser'
$s.WindowStyle = 1
$s.Save()
Write-Output $lnk
