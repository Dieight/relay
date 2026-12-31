# Read-only. Uses the caller's own identity. Print counts, never source task bodies.
param([int]$TaskId = 21)
$ErrorActionPreference = 'Stop'
if ($TaskId -lt 1) {throw 'Expected a positive task number'}
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$previous = $env:Path
$work = Join-Path $root ('var\measure-' + [Guid]::NewGuid().ToString('N'))
$entry = Join-Path $work 'codex-task.ps1'
New-Item -Path $work -ItemType Directory -Force | Out-Null
Push-Location $root
try {
  node --input-type=module -e "import {powershellWrapper} from './tools/windows-entry.mjs';import {writeFileSync} from 'node:fs';writeFileSync(process.argv[1],powershellWrapper(process.execPath,process.cwd(),'codex'),{flag:'wx'})" $entry
  if ($LASTEXITCODE) {throw 'Could not build candidate entry'}
  $env:Path = $work + ';' + $previous
  if ((Get-Command codex-task).Source -ne $entry) {throw 'Wrong entry'}
  $identity = codex-task whoami --json | ConvertFrom-Json
  if ($identity.me.id -ne 'codex') {throw 'Wrong identity'}
  $null = codex-task inbox unread --json
  if ($LASTEXITCODE) {throw 'Inbox read failed'}
  function Measure-RelayResult([string]$data) {
    if (-not $data) {throw 'Empty response'}
    return [ordered]@{chars=$data.Length;utf8=[Text.Encoding]::UTF8.GetByteCount($data)}
  }
  function Get-RelayVersions($items) {
    return (@($items | ForEach-Object { "$($_.id)/$($_.version)" }) -join ',')
  }
  $a = codex-task show $TaskId --full --json
  $b = codex-task show $TaskId --json
  $s = codex-task show $TaskId --section sections --json
  $c = codex-task list mine --full --json
  $d = codex-task mine --json
  if ($LASTEXITCODE) {throw 'Read failed'}
  $ta = ($a | ConvertFrom-Json).task
  $tb = ($b | ConvertFrom-Json).task
  $tc = ($c | ConvertFrom-Json).tasks
  $td = ($d | ConvertFrom-Json).tasks
  if ($ta.version -ne $tb.version -or (Get-RelayVersions $tc) -ne (Get-RelayVersions $td)) {throw 'Tasks changed. Repeat for paired comparison.'}
  [ordered]@{
    task=$TaskId; version=$ta.version; count=$tc.Count
    show=[ordered]@{full=Measure-RelayResult $a; default=Measure-RelayResult $b; sections=Measure-RelayResult $s}
    mine=[ordered]@{full=Measure-RelayResult $c; default=Measure-RelayResult $d}
  } | ConvertTo-Json -Depth 5
} finally {
  $env:Path = $previous
  Pop-Location
  if (Test-Path -LiteralPath $entry) {Remove-Item -LiteralPath $entry}
  if ((Get-ChildItem -LiteralPath $work -Force | Measure-Object).Count -eq 0) {Remove-Item -LiteralPath $work}
}
