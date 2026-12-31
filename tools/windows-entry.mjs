import { join } from 'node:path'

export const localEntries = [
  ['codex-task', 'codex'],
  ['agy-task', 'agy'],
  ['dot-task', 'dot'],
  ['dot-review-task', 'dot-review'],
  ['relay-wake', null],
]
const quote = value => "'" + value.replaceAll("'", "''") + "'"
export function commandWrapper(node, release, actor, legacy = false) {
  const entry = join(release, 'client', actor === null ? 'wake.mjs' : 'local.mjs')
  return [
    '@echo off',
    'setlocal DisableDelayedExpansion',
    '"' + node + '" "' + entry + '"' + (actor ? ' ' + actor + (legacy ? '' : ' --legacy-cmd') : '') + ' %*',
    'exit /b %errorlevel%',
    '',
  ].join('\r\n')
}

// This is a script, not a cmd.exe shim. User data is serialized by PowerShell
// itself and never interpolated into another command or native argument list.
// A UTF-8 BOM also makes non-ASCII installation paths readable in PS 5.1.
export function powershellWrapper(node, release, actor) {
  const entry = join(release, 'client', actor === null ? 'wake.mjs' : 'local.mjs')
  return [
    '\uFEFF# RelayWorkspace Relay managed PowerShell entry v1',
    '$relayArgs = @($args | ForEach-Object { [string]$_ })',
    '$relayItems = @($input)',
    '$relayPayload = $null',
    'if ($relayItems.Count -gt 0) {',
    '  if (@($relayItems | Where-Object { $_ -isnot [string] }).Count -eq 0) {',
    '    $relayPayload = $relayItems -join "`n"',
    '  } elseif ($relayItems.Count -eq 1 -and $null -ne $relayItems[0] -and ($relayItems[0] -is [System.Collections.IDictionary] -or $relayItems[0].GetType().FullName -eq "System.Management.Automation.PSCustomObject")) {',
    '    $relayPayload = ConvertTo-Json -InputObject $relayItems[0] -Depth 20 -Compress',
    '  } else {',
    "    [Console]::Error.WriteLine('Relay expects one JSON object or JSON text via --stdin.')",
    '    exit 1',
    '  }',
    '}',
    '$relayEnvelope = ConvertTo-Json -InputObject @{ args = $relayArgs; payload = $relayPayload } -Depth 4 -Compress',
    '$relayOuter = @()',
    "if ($relayArgs -contains '--json') { $relayOuter = @('--json') }",
    '$relayUtf8 = [Text.UTF8Encoding]::new($false, $true)',
    '$relayOldConsole = [Console]::OutputEncoding',
    '$relayExit = 1',
    'try {',
    '  $OutputEncoding = $relayUtf8',
    '  [Console]::OutputEncoding = $relayUtf8',
    '  $PSNativeCommandUseErrorActionPreference = $false',
    '  $relayEnvelope | & ' +
      quote(node) +
      ' ' +
      quote(entry) +
      (actor ? ' ' + quote(actor) : '') +
      " '--pwsh-envelope' @relayOuter",
    '  $relayExit = $LASTEXITCODE',
    '} finally {',
    '  [Console]::OutputEncoding = $relayOldConsole',
    '}',
    'exit $relayExit',
    '',
  ].join('\r\n')
}
