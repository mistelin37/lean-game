# Lean LSP bridge (same protocol the VS Code Lean extension uses).
#
#   - starts ONE `lean --server` process and keeps it alive
#   - opens a single temporary document and replaces its text with
#     textDocument/didChange for every changed submission
#   - caches the last checked document so cursor-move-only tasks skip
#     didChange and waitForDiagnostics
#   - waits for the server to finish a new document version
#     (textDocument/waitForDiagnostics), collects textDocument/publishDiagnostics
#   - queries $/lean/plainGoal at the cursor line (goal) and at the end of
#     the last non-empty line (endGoal)
#   - pushes { diagnostics, goal, endGoal, ms } to the local server
#
# The Lean server does the incremental checking; this script is only a thin LSP client.
# ASCII only: Windows PowerShell 5.1 reads BOM-less scripts as ANSI.
param(
  [int]$Port = 8080,
  [string]$HostName = '127.0.0.1',
  [string]$Dir = '',
  [string]$LeanExe = '',
  [string]$MathlibDir = ''
)
$ErrorActionPreference = 'SilentlyContinue'
if (-not $Dir) { $Dir = Join-Path $env:TEMP 'lean_game_lsp' }
New-Item -ItemType Directory -Force -Path $Dir | Out-Null
$utf8 = New-Object System.Text.UTF8Encoding($false)
$base = 'http://' + $HostName + ':' + $Port

function Log([string]$m) { Write-Host ('[' + (Get-Date -Format 'HH:mm:ss') + '] ' + $m) }

# Pick a concrete installed Lean toolchain binary instead of the elan shim.
# The elan shim resolves the default "stable" toolchain and may try to download
# the latest release (which fails on TLS/revocation checks here and breaks every
# request). An installed toolchain binary never does that.
function Get-LeanExe {
  if ($LeanExe -and (Test-Path -LiteralPath $LeanExe)) { return $LeanExe }
  if ($env:LEAN_GAME_LEAN -and (Test-Path $env:LEAN_GAME_LEAN)) { return $env:LEAN_GAME_LEAN }
  # The game must use the folder selected by the user. Do not fall back to
  # the global elan/PATH toolchain: that would report a connection even when
  # the selected folder has no Lean/Mathlib.
  return $null
}
$leanExe = Get-LeanExe
if (-not $leanExe) {
  Log 'ERROR: lean not found in PATH or ~/.elan/bin'
  exit 1
}

$docFile = Join-Path $Dir 'proof_goal.lean'
$docUri = ([System.Uri]$docFile).AbsoluteUri
if (-not (Test-Path -LiteralPath $docFile)) {
  [System.IO.File]::WriteAllText($docFile, "-- Lean proof scratch document`n", $utf8)
}

$script:proc = $null
$script:inStream = $null
$script:outStream = $null
$script:nextId = 0
$script:docVersion = 0
$script:docOpen = $false
$script:lastCode = $null
$script:lastVersion = 0
$script:lastDiags = @()
$script:lastDiagsReady = $false
$script:lastEndGoal = $null
$script:lastEndReady = $false

function Get-Http([string]$path, [int]$timeoutMs) {
  try {
    $req = [System.Net.HttpWebRequest]::Create($base + $path)
    $req.Method = 'GET'
    $req.Timeout = $timeoutMs
    $resp = $req.GetResponse()
    $reader = New-Object System.IO.StreamReader($resp.GetResponseStream(), $utf8)
    $body = $reader.ReadToEnd()
    $reader.Close()
    $resp.Close()
    return $body
  } catch { return $null }
}
function Post-Json([string]$path, [string]$json, [int]$timeoutMs) {
  try {
    $bytes = $utf8.GetBytes($json)
    $req = [System.Net.HttpWebRequest]::Create($base + $path)
    $req.Method = 'POST'
    $req.ContentType = 'application/json'
    $req.Timeout = $timeoutMs
    $req.ContentLength = $bytes.Length
    $s = $req.GetRequestStream()
    $s.Write($bytes, 0, $bytes.Length)
    $s.Close()
    $resp = $req.GetResponse()
    $resp.Close()
  } catch { }
}

function New-LspId { $script:nextId++; return $script:nextId }

function Send-Lsp($obj) {
  try {
    $json = $obj | ConvertTo-Json -Depth 40 -Compress
    $bytes = $utf8.GetBytes($json)
    $hdr = [System.Text.Encoding]::ASCII.GetBytes("Content-Length: $($bytes.Length)`r`n`r`n")
    $script:inStream.Write($hdr, 0, $hdr.Length)
    $script:inStream.Write($bytes, 0, $bytes.Length)
    $script:inStream.Flush()
    return $true
  } catch { return $false }
}
# Read exactly n bytes with a wall-clock budget. Returns $null on EOF/timeout.
function Read-Bytes([int]$n, [DateTime]$deadline) {
  if ($n -le 0) { return @() }
  $buf = New-Object byte[] $n
  $got = 0
  while ($got -lt $n) {
    $rem = [int]($deadline - [DateTime]::UtcNow).TotalMilliseconds
    if ($rem -le 0) { return $null }
    try {
      $stream = $script:outStream
      $ar = $stream.BeginRead($buf, $got, $n - $got, $null, $null)
      if (-not $ar.AsyncWaitHandle.WaitOne($rem, $false)) { return $null }
      $k = $stream.EndRead($ar)
      if ($k -le 0) { return $null }
      $got += $k
    } catch { return $null }
  }
  return $buf
}
function Read-LspMsg([int]$timeoutMs) {
  $deadline = [DateTime]::UtcNow.AddMilliseconds($timeoutMs)
  $headerBytes = New-Object System.Collections.Generic.List[byte]
  while ($true) {
    $b = Read-Bytes 1 $deadline
    if ($null -eq $b) { return $null }
    $headerBytes.Add([byte]$b[0])
    $cnt = $headerBytes.Count
    if ($cnt -ge 4) {
      if ($headerBytes[$cnt-4] -eq 13 -and $headerBytes[$cnt-3] -eq 10 -and $headerBytes[$cnt-2] -eq 13 -and $headerBytes[$cnt-1] -eq 10) { break }
    }
  }
  $hdrText = [System.Text.Encoding]::ASCII.GetString($headerBytes.ToArray())
  $m = [regex]::Match($hdrText, 'Content-Length:\s*(\d+)')
  if (-not $m.Success) { return $null }
  $len = [int]$m.Groups[1].Value
  $body = Read-Bytes $len $deadline
  if ($null -eq $body) { return $null }
  $text = $utf8.GetString($body)
  try { return ($text | ConvertFrom-Json) } catch { return $null }
}
# Read LSP messages until the response with id $id arrives. While waiting, remember the last
# publishDiagnostics for this document; $wantVersion (-1 = any) keeps only that version.
function Wait-LspResponse([int]$id, [int]$timeoutMs, [int]$wantVersion) {
  $deadline = [DateTime]::UtcNow.AddMilliseconds($timeoutMs)
  $lastDiag = $null
  while ($true) {
    $rem = [int]($deadline - [DateTime]::UtcNow).TotalMilliseconds
    if ($rem -le 0) { return @{ ok = $false; error = 'timeout'; diagnostics = $lastDiag } }
    $msg = Read-LspMsg $rem
    if ($null -eq $msg) { return @{ ok = $false; error = 'stream closed or timeout'; diagnostics = $lastDiag } }
    $hasMethod = ($null -ne $msg.PSObject.Properties['method'])
    $hasId = ($null -ne $msg.PSObject.Properties['id'])
    if ($hasMethod -and $hasId) {
      # Server-to-client request (client/registerCapability, workspace/inlayHint/refresh, ...).
      # We do not support any of them, so acknowledge with null.
      [void](Send-Lsp @{ jsonrpc = '2.0'; id = $msg.id; result = $null })
      continue
    }
    if ($hasMethod) {
      if ($msg.method -eq 'textDocument/publishDiagnostics' -and $msg.params) {
        if ([string]$msg.params.uri -eq $docUri) {
          if ($wantVersion -lt 0 -or $null -eq $msg.params.version -or [int]$msg.params.version -eq $wantVersion) {
            $lastDiag = $msg.params
          }
        }
      }
      continue
    }
    if ($hasId) {
      try {
        if ([int]$msg.id -eq $id) { return @{ ok = $true; result = $msg.result; diagnostics = $lastDiag } }
      } catch { }
    }
  }
}

function Stop-Lsp {
  try { if ($script:proc -and -not $script:proc.HasExited) { $script:proc.Kill() } } catch { }
  try { if ($script:inStream) { $script:inStream.Close() } } catch { }
  try { if ($script:outStream) { $script:outStream.Close() } } catch { }
  $script:proc = $null
  $script:inStream = $null
  $script:outStream = $null
  $script:docOpen = $false
  $script:lastCode = $null
  $script:lastDiags = @()
  $script:lastDiagsReady = $false
  $script:lastEndGoal = $null
  $script:lastEndReady = $false
}
function Start-Lsp {
  Stop-Lsp
  try {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $mathlibRoot = if ($MathlibDir) { $MathlibDir } else { '' }
    $engineLean = if ($LeanExe) { $LeanExe } else { $leanExe }
    $lakeExe = ''
    $hasLakefile = $false
    if ($mathlibRoot) {
      $hasLakefile = (Test-Path -LiteralPath (Join-Path $mathlibRoot 'lakefile.lean')) -or (Test-Path -LiteralPath (Join-Path $mathlibRoot 'lakefile.toml'))
      if ($hasLakefile) {
        $cand = Join-Path (Split-Path $engineLean) 'lake.exe'
        if (Test-Path -LiteralPath $cand) { $lakeExe = $cand }
        if (-not $lakeExe) {
          $cand = Join-Path $mathlibRoot 'lake.exe'
          if (Test-Path -LiteralPath $cand) { $lakeExe = $cand }
        }
        if (-not $lakeExe) {
          $cand = Join-Path $mathlibRoot 'bin\lake.exe'
          if (Test-Path -LiteralPath $cand) { $lakeExe = $cand }
        }
      }
    }
    if ($hasLakefile) {
      # Do not run `lake env` at every LSP start: Lake may need to write
      # `.lake\config\0\lakefile.olean.lock`, which fails in restricted
      # environments. Build the equivalent LEAN_PATH from the already-built
      # project and dependency libraries and launch the Lean server directly.
      $paths = @()
      $projectLib = Join-Path $mathlibRoot '.lake\build\lib\lean'
      if (Test-Path -LiteralPath $projectLib) { $paths += $projectLib }
      $packages = Join-Path $mathlibRoot '.lake\packages'
      if (Test-Path -LiteralPath $packages) {
        Get-ChildItem $packages -Directory -ErrorAction SilentlyContinue | ForEach-Object {
          $lib = Join-Path $_.FullName '.lake\build\lib\lean'
          if (Test-Path -LiteralPath $lib) { $paths += $lib }
        }
      }
      if ($paths.Count -gt 0) { $env:LEAN_PATH = ($paths -join ';') }
      # Mathlib locks the Lean 4.36.0-rc1 toolchain; prefer that exact engine.
      $mathlibLean = 'D:\software\lean\lean-4.36.0-rc1-windows\bin\lean.exe'
      if (Test-Path -LiteralPath $mathlibLean) { $engineLean = $mathlibLean }
      if (-not (Test-Path -LiteralPath $engineLean)) { $engineLean = $leanExe }
      $psi.FileName = $engineLean
      $psi.Arguments = '--server'
      $psi.WorkingDirectory = $mathlibRoot
    } else {
      $mathlibRoot = ''
      $psi.FileName = $engineLean
      $psi.Arguments = '--server'
      $psi.WorkingDirectory = $Dir
    }
    $psi.UseShellExecute = $false
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $false
    $psi.CreateNoWindow = $true
    $script:proc = [System.Diagnostics.Process]::Start($psi)
    $script:inStream = $script:proc.StandardInput.BaseStream
    $script:outStream = $script:proc.StandardOutput.BaseStream
  } catch {
    Log ('failed to start lean --server: ' + $_.Exception.Message)
    return $false
  }
  $script:nextId = 0
  $script:docVersion = 0
  $script:docOpen = $false
  $id = New-LspId
  Log 'Starting Lean LSP server'
  $ok = Send-Lsp @{
    jsonrpc = '2.0'; id = $id; method = 'initialize'
    params = @{
      processId = $null
      clientInfo = @{ name = 'lean-workbench'; version = '1' }
      rootUri = $null
      capabilities = @{}
      trace = 'off'
      initializationOptions = @{ hasWidgets = $false }
    }
  }
  if (-not $ok) { Log 'failed to send initialize'; return $false }
  Log 'Waiting for Lean initialize'
  $r = Wait-LspResponse $id 600000 -1
  if (-not $r.ok) { Log ('initialize failed: ' + $r.error); return $false }
  Log 'Lean initialize OK'
  [void](Send-Lsp @{ jsonrpc = '2.0'; method = 'initialized'; params = $null })
  return $true
}
function Ensure-Lsp {
  if ($script:proc -and -not $script:proc.HasExited -and $script:inStream -and $script:outStream) { return $true }
  return Start-Lsp
}
# Position at the end of the last non-empty line.
function Get-GoalPosition([string]$text) {
  $lines = $text -split "`n"
  for ($i = $lines.Length - 1; $i -ge 0; $i--) {
    $l = $lines[$i].TrimEnd("`r")
    if ($l.Trim().Length -gt 0) { return @{ line = $i; character = $l.Length } }
  }
  return @{ line = 0; character = 0 }
}
# Position at the end of a specific 0-based line (clamped to the document).
function Get-LinePosition([string]$text, [int]$line) {
  $lines = $text -split "`n"
  if ($line -lt 0) { $line = 0 }
  if ($line -ge $lines.Length) { $line = $lines.Length - 1 }
  if ($line -lt 0) { return @{ line = 0; character = 0 } }
  $l = $lines[$line].TrimEnd("`r")
  return @{ line = $line; character = $l.Length }
}
function Query-PlainGoal([string]$uri, $pos, [int]$wantVersion) {
  $gid = New-LspId
  $sent = Send-Lsp @{
    jsonrpc = '2.0'; id = $gid; method = '$/lean/plainGoal'
    params = @{ textDocument = @{ uri = $uri }; position = @{ line = $pos.line; character = $pos.character } }
  }
  if (-not $sent) { return @{ ok = $false; error = 'send failed'; goal = $null } }
  $g = Wait-LspResponse $gid 600000 $wantVersion
  if (-not $g.ok) { return @{ ok = $false; error = $g.error; goal = $null } }
  return @{ ok = $true; goal = $g.result }
}

function Query-InteractiveGoals([string]$uri, $pos, [int]$wantVersion) {
  $cid = New-LspId
  $sent = Send-Lsp @{
    jsonrpc = '2.0'; id = $cid; method = '$/lean/rpc/connect'
    params = @{ uri = $uri }
  }
  if (-not $sent) { return @{ ok = $false; error = 'rpc connect send failed' } }
  $c = Wait-LspResponse $cid 600000 $wantVersion
  if (-not $c.ok -or $null -eq $c.result -or $null -eq $c.result.sessionId) { return @{ ok = $false; error = 'rpc connect failed' } }
  $sid = $c.result.sessionId
  $gid = New-LspId
  $params = @{
    textDocument = @{ uri = $uri }
    position = @{ line = $pos.line; character = $pos.character }
    sessionId = $sid
    method = 'Lean.Widget.getInteractiveGoals'
    params = @{ textDocument = @{ uri = $uri }; position = @{ line = $pos.line; character = $pos.character } }
  }
  $sent = Send-Lsp @{ jsonrpc = '2.0'; id = $gid; method = '$/lean/rpc/call'; params = $params }
  if (-not $sent) { return @{ ok = $false; error = 'rpc call send failed' } }
  $g = Wait-LspResponse $gid 600000 $wantVersion
  if (-not $g.ok) { return @{ ok = $false; error = $g.error } }
  return @{ ok = $true; result = $g.result }
}

function Handle-Task([string]$id, [string]$code, $line) {
  # Only the selected Mathlib project gets `import Mathlib`; a plain Lean
  # directory stays a standalone core Lean environment.
  $importOffset = 0
  if ($MathlibDir -and ($code -notmatch '(?m)^\s*import\s+Mathlib\b')) {
    $code = "import Mathlib`n`n" + $code
    $importOffset = 2
    # The UI sends line numbers relative to the theorem document; adding the
    # Mathlib import shifts every source line down by two.
    if ($null -ne $line -and [string]$line -ne '') {
      try { $line = [string]([int]$line + $importOffset) } catch { }
    }
  }
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  if (-not (Ensure-Lsp)) { return @{ id = $id; error = 'Lean language server could not be started' } }
  $uri = $docUri
  $ver = 0
  $diags = @()
  $cacheHit = ($script:docOpen -and $script:lastDiagsReady -and ($script:lastCode -ceq $code))
  if ($cacheHit) {
    $ver = $script:lastVersion
    $diags = @($script:lastDiags)
  } else {
    $script:docVersion++
    $ver = $script:docVersion
    $sent = $false
    if (-not $script:docOpen) {
      $sent = Send-Lsp @{
        jsonrpc = '2.0'; method = 'textDocument/didOpen'
        params = @{ textDocument = @{ uri = $uri; languageId = 'lean4'; version = $ver; text = $code } }
      }
      $script:docOpen = $true
    } else {
      $sent = Send-Lsp @{
        jsonrpc = '2.0'; method = 'textDocument/didChange'
        params = @{ textDocument = @{ uri = $uri; version = $ver }; contentChanges = @(@{ text = $code }) }
      }
    }
    if (-not $sent) { return @{ id = $id; error = 'failed to send document to Lean language server' } }

    $wtId = New-LspId
    Log ('[' + $id + '] waiting diagnostics v=' + $ver)
    [void](Send-Lsp @{ jsonrpc = '2.0'; id = $wtId; method = 'textDocument/waitForDiagnostics'; params = @{ uri = $uri; version = $ver } })
    $w = Wait-LspResponse $wtId 900000 $ver
    Log ('[' + $id + '] diagnostics done ok=' + $w.ok)
    if (-not $w.ok) { return @{ id = $id; error = ('waitForDiagnostics failed: ' + $w.error) } }
    $diags = @()
    if ($w.diagnostics) { $diags = @($w.diagnostics.diagnostics) }
    if ($importOffset -gt 0) {
      # Lean reports ranges in the synthetic document, which has `import Mathlib`
      # and a blank line prepended. Convert diagnostics back to the user's code.
      foreach ($d in $diags) {
        foreach ($r in @($d.range, $d.fullRange)) {
          if ($null -ne $r -and $null -ne $r.start) {
            $r.start.line = [Math]::Max(0, [int]$r.start.line - $importOffset)
            if ($null -ne $r.end) { $r.end.line = [Math]::Max(0, [int]$r.end.line - $importOffset) }
          }
        }
      }
    }
    $script:lastCode = $code
    $script:lastVersion = $ver
    $script:lastDiags = $diags
    $script:lastDiagsReady = $true
    $script:lastEndGoal = $null
    $script:lastEndReady = $false
  }

  $endPos = Get-GoalPosition $code
  $cursorPos = $endPos
  $hasLine = $false
  $ln = -1
  if ($null -ne $line -and [string]$line -ne '') {
    try { $ln = [int]$line; $hasLine = $true } catch { }
  }
  if ($hasLine) {
    $docLines = $code -split "`n"
    if ($ln -lt 0) { $ln = 0 }
    if ($ln -ge $docLines.Length) { $ln = [Math]::Max(0, $docLines.Length - 1) }
    $cursorPos = Get-LinePosition $code $ln
  }

  $samePos = ($cursorPos.line -eq $endPos.line -and $cursorPos.character -eq $endPos.character)
  $cursorGoal = $null
  $endGoal = $null
  if ($samePos) {
    if ($script:lastEndReady) {
      $endGoal = $script:lastEndGoal
    } else {
      $qEnd = Query-PlainGoal $uri $endPos $ver
      if (-not $qEnd.ok) { return @{ id = $id; error = ('plainGoal failed: ' + $qEnd.error) } }
      $endGoal = $qEnd.goal
      $script:lastEndGoal = $endGoal
      $script:lastEndReady = $true
    }
    $cursorGoal = $endGoal
  } else {
    if ($script:lastEndReady) {
      $endGoal = $script:lastEndGoal
    } else {
      $qEnd = Query-PlainGoal $uri $endPos $ver
      if (-not $qEnd.ok) { return @{ id = $id; error = ('plainGoal failed: ' + $qEnd.error) } }
      $endGoal = $qEnd.goal
      $script:lastEndGoal = $endGoal
      $script:lastEndReady = $true
    }
    $qCur = Query-PlainGoal $uri $cursorPos $ver
    if (-not $qCur.ok) { return @{ id = $id; error = ('plainGoal failed: ' + $qCur.error) } }
    $cursorGoal = $qCur.goal
  }

  $interactive = $null
  try {
    $iq = Query-InteractiveGoals $uri $cursorPos $ver
    if ($iq.ok -and $null -ne $iq.result) { $interactive = $iq.result }
  } catch { }
  return @{ id = $id; diagnostics = $diags; goal = $cursorGoal; endGoal = $endGoal; interactiveGoal = $interactive; ms = [int]$sw.ElapsedMilliseconds }
}

Log ('lean LSP bridge ready: ' + $base + '  dir=' + $Dir)
if ($MathlibDir -and (Test-Path -LiteralPath (Join-Path $MathlibDir 'lakefile.lean'))) { Log ('lean server (Mathlib, prebuilt LEAN_PATH): ' + $MathlibDir) } else { Log ('lean server: ' + $leanExe) }
$misses = 0
try {
  while ($true) {
    $body = Get-Http ('/queue-next?proto=lsp3') 30000
    if ($null -eq $body) {
      $misses++
      if ($misses -ge 8) { Log 'server is gone; stopping bridge'; break }
      Start-Sleep -Milliseconds 500
      continue
    }
    $misses = 0
    if ($body.Trim() -eq '{}') { continue }
    $task = $null
    try { $task = $body | ConvertFrom-Json } catch { continue }
    if ($task.shutdown) { Log 'server requested shutdown'; break }
    Log ('got task ' + $task.id)
    if (-not $task.id) { continue }
    # Windows PowerShell 5.1's ConvertFrom-Json can replace non-ASCII text
    # (quantifier/arrow symbols) with '?'. Decode the raw JSON "code" value by extracting its
    # escaped string and converting the JSON escapes to real characters.
    $codeForTask = [string]$task.code
    try {
      $codePattern = [regex]::Match($body, '"code"\s*:\s*"((?:\\.|[^"\\])*)"')
      if ($codePattern.Success) {
        $raw = '"' + $codePattern.Groups[1].Value + '"'
        # Complete the JSON string, then decode it as UTF-8 via StreamReader.
        $full = '{"code":' + $raw + '}'
        $bytes = $utf8.GetBytes($full)
        $ms = New-Object System.IO.MemoryStream(,$bytes)
        $sr = New-Object System.IO.StreamReader($ms, $utf8)
        $tmpJson = $sr.ReadToEnd()
        $sr.Close(); $ms.Close()
        # The JSON text is still valid UTF-16 text here; parse JSON escapes
        # with a tiny JavaScriptSerializer (available in .NET Framework).
        Add-Type -AssemblyName System.Web.Extensions -ErrorAction SilentlyContinue
        $ser = New-Object System.Web.Script.Serialization.JavaScriptSerializer
        $o = $ser.DeserializeObject($tmpJson)
        $codeForTask = [string]$o['code']
      }
    } catch { }
    try {
      $res = Handle-Task ([string]$task.id) $codeForTask $task.line
    } catch {
      $errText = 'bridge exception: ' + $_.Exception.Message
      try { $res = @{ id = [string]$task.id; error = $errText; ms = 0 } } catch { $res = @{ id = 'unknown'; error = $errText; ms = 0 } }
    }
    $res['proto'] = 'lsp3'
    try {
      $json = $res | ConvertTo-Json -Depth 20 -Compress
    } catch {
      $json = @{ id = [string]$task.id; proto = 'lsp3'; error = ('bridge result serialization failed: ' + $_.Exception.Message); ms = 0 } | ConvertTo-Json -Depth 5 -Compress
    }
    Post-Json '/verify-push' $json 15000
    if ($res.ContainsKey('error')) {
      Log ('[' + $task.id + '] ERROR ' + $res.error)
    } else {
      $diagCount = 0; if ($res.ContainsKey('diagnostics') -and $res.diagnostics) { $diagCount = @($res.diagnostics).Count }
      $goalCount = 'null'
      if ($res.ContainsKey('goal') -and $res.goal -and $res.goal.goals) { $goalCount = @($res.goal.goals).Count }
      $endCount = 'null'
      if ($res.ContainsKey('endGoal') -and $res.endGoal -and $res.endGoal.goals) { $endCount = @($res.endGoal.goals).Count }
      Log ('[' + $task.id + '] ' + $res.ms + 'ms diags=' + $diagCount + ' goal=' + $goalCount + ' end=' + $endCount)
    }
  }
} finally {
  Stop-Lsp
  Log 'lean LSP bridge stopped'
}







