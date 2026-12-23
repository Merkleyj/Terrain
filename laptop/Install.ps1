# Builds Jarvis on this computer, starts it, and has it start with Windows.
# Safe to run again after an update. -Remove stops it starting with Windows.
param([switch]$Remove)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$data = Join-Path $env:LOCALAPPDATA 'Jarvis'
$exe = Join-Path $here 'Jarvis.exe'
$link = Join-Path ([Environment]::GetFolderPath('Startup')) 'Jarvis.lnk'

try {
  # Only ever the copy in this folder, not some other program called Jarvis.
  Get-Process Jarvis -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe } | ForEach-Object { $_.Kill(); $_.WaitForExit(5000) | Out-Null }
  if ($Remove) {
    if (Test-Path $link) { Remove-Item $link }
    Write-Host 'Jarvis is stopped and will not start with Windows. You can delete this folder.'
    exit 0
  }

  New-Item -ItemType Directory -Force $data | Out-Null
  # The laptop's key arrives as a plain file once. Lock it to this Windows account.
  $plain = Join-Path $here 'laptop-key.txt'
  if (Test-Path $plain) {
    Add-Type -AssemblyName System.Security
    $bytes = [Text.Encoding]::UTF8.GetBytes((Get-Content $plain -Raw).Trim())
    [IO.File]::WriteAllBytes((Join-Path $data 'key.bin'), [Security.Cryptography.ProtectedData]::Protect($bytes, $null, 'CurrentUser'))
    Remove-Item $plain
  }
  if (-not (Test-Path (Join-Path $data 'key.bin'))) { throw 'The laptop key is missing. Ask Jarvis in the project chat for a new one.' }

  $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
  if (-not (Test-Path $csc)) { throw 'The Windows compiler was not found.' }
  & $csc /nologo /target:winexe /out:$exe /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Security.dll (Join-Path $here 'Jarvis.cs')
  if ($LASTEXITCODE -ne 0) { throw 'Jarvis did not build.' }

  $s = (New-Object -ComObject WScript.Shell).CreateShortcut($link)
  $s.TargetPath = $exe; $s.WorkingDirectory = $here; $s.Save()
  Start-Process $exe
  Write-Host 'Jarvis is running. Look for the green circle near the clock.'
} catch {
  Write-Host ('Jarvis was not installed: ' + $_.Exception.Message)
  exit 1
}
