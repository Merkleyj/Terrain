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

  # Jarvis's own voice, about 360 MB, downloaded once. Kept out of this folder so
  # that backups don't carry it. If it can't be had, the browser's voice is used.
  $speech = Join-Path $data 'speech'
  $done = Join-Path $speech 'ready.txt'
  if (-not (Test-Path $done)) {
    try {
      Write-Host 'Downloading the voice. This happens once and can take a few minutes.'
      New-Item -ItemType Directory -Force $speech | Out-Null
      # sherpa-onnx 2 dropped the pronunciation of numbers and rarer words, so stay on 1.13.8.
      $files = @(
        @('dll.zip', 'https://api.nuget.org/v3-flatcontainer/org.k2fsa.sherpa.onnx/1.13.8/org.k2fsa.sherpa.onnx.1.13.8.nupkg', 'f89f28fc6fbbc894a46c2c73b040780ec6ea7a21400d9d219dce4d2333981d57'),
        @('native.zip', 'https://api.nuget.org/v3-flatcontainer/org.k2fsa.sherpa.onnx.runtime.win-x64/1.13.8/org.k2fsa.sherpa.onnx.runtime.win-x64.1.13.8.nupkg', '2257c06893d1d90792ea3157606de33a51122d935b6913bed5442d2ffb9e9bd7'),
        @('model.tar.bz2', 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-multi-lang-v1_0.tar.bz2', '60703707bc05ccd48d60e1eb723f38b07d6e474795a0b6a588d7220400e0f7a4'))
      $tar = Join-Path $env:WINDIR 'System32\tar.exe'
      foreach ($f in $files) {
        $to = Join-Path $speech $f[0]
        & (Join-Path $env:WINDIR 'System32\curl.exe') -sSfL --retry 3 -o $to $f[1]
        if ($LASTEXITCODE -ne 0) { throw ('could not download ' + $f[0]) }
        if ((Get-FileHash $to -Algorithm SHA256).Hash -ne $f[2]) { throw ($f[0] + ' is not the file that was expected') }
        & $tar -xf $to -C $speech
        if ($LASTEXITCODE -ne 0) { throw ('could not unpack ' + $f[0]) }
        Remove-Item $to
      }
      Copy-Item (Join-Path $speech 'lib\net45\sherpa-onnx.dll'), (Join-Path $speech 'runtimes\win-x64\native\*.dll') $speech
      Set-Content $done 'George'
    } catch { Write-Host ('Using the browser voice for now: ' + $_.Exception.Message) }
  }

  $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
  if (-not (Test-Path $csc)) { throw 'The Windows compiler was not found.' }
  $build = @('/nologo', '/target:winexe', '/platform:x64', "/out:$exe", '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', '/r:System.Security.dll', (Join-Path $here 'Jarvis.cs'))
  if (Test-Path $done) { $build += @('/define:SPEECH', ('/r:' + (Join-Path $speech 'sherpa-onnx.dll')), (Join-Path $here 'Speech.cs')) }
  & $csc $build
  if ($LASTEXITCODE -ne 0) { throw 'Jarvis did not build.' }

  $s = (New-Object -ComObject WScript.Shell).CreateShortcut($link)
  $s.TargetPath = $exe; $s.WorkingDirectory = $here; $s.Save()
  Start-Process $exe
  Write-Host 'Jarvis is running. Look for the green circle near the clock.'
} catch {
  Write-Host ('Jarvis was not installed: ' + $_.Exception.Message)
  exit 1
}
