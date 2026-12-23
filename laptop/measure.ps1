# Times how long Jarvis takes to start answering, without the microphone.
# Prints numbers only. Costs a cent or two of Claude per run and saves nothing.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Net.Http
$here = 'http://localhost:47821'
$http = New-Object System.Net.Http.HttpClient
function Local($path, $body) {
  $q = New-Object System.Net.Http.HttpRequestMessage ($(if ($body) { 'POST' } else { 'GET' })), ($here + $path)
  $q.Headers.Add('Sec-Fetch-Site', 'same-origin')
  if ($body) { $q.Content = New-Object System.Net.Http.StringContent $body }
  $http.SendAsync($q).Result
}
$c = (Local '/config').Content.ReadAsStringAsync().Result | ConvertFrom-Json
function Ask($body) {
  $q = New-Object System.Net.Http.HttpRequestMessage 'POST', $c.url
  $q.Headers.TryAddWithoutValidation('Authorization', 'Bearer ' + $c.key) | Out-Null
  $q.Content = New-Object System.Net.Http.StringContent $body, ([Text.Encoding]::UTF8), 'application/json'
  $http.SendAsync($q, 'ResponseHeadersRead').Result
}
function Turn($label, $said, $opening) {
  $body = @{ messages = @(); said = $said }
  if ($opening) { $body.opening = $opening }
  $w = [Diagnostics.Stopwatch]::StartNew()
  $r = New-Object IO.StreamReader ((Ask ($body | ConvertTo-Json -Compress)).Content.ReadAsStreamAsync().Result)
  $text = ''; $piece = ''; $first = 0; $ready = 0
  while ($null -ne ($line = $r.ReadLine())) {
    if (-not $line.StartsWith('data: ')) { continue }
    $d = $line.Substring(6) | ConvertFrom-Json
    if ($d.error) { "$label error: $($d.error)"; return }
    if ($d.text) {
      if (-not $first) { $first = $w.ElapsedMilliseconds }
      $text += $d.text
      if (-not $piece -and $text -match '^(.{15,}?[,;:.!?])\s') {
        $piece = $matches[1]
        (Local '/say' $piece).Content.ReadAsByteArrayAsync().Result | Out-Null
        $ready = $w.ElapsedMilliseconds
      }
    }
  }
  if (-not $piece) { (Local '/say' $text).Content.ReadAsByteArrayAsync().Result | Out-Null; $ready = $w.ElapsedMilliseconds; $piece = $text }
  "$label first words $first ms, sound ready $ready ms, first piece $($piece.Length) letters"
}
$q = 'How many open to-dos do I have? This is a test, so save nothing.'
foreach ($i in 1..3) {
  Turn "without warm-up $i" $q ''
  $w = [Diagnostics.Stopwatch]::StartNew()
  $o = ((Ask '{"warm":true}').Content.ReadAsStringAsync().Result | ConvertFrom-Json).opening
  "warm-up $i took $($w.ElapsedMilliseconds) ms"
  Turn "with warm-up $i" $q $o
}
