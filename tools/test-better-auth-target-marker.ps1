param([string] $NodeExecutable = 'node')
$ErrorActionPreference = 'Stop'

$harnessPath = Join-Path $PSScriptRoot 'test-migration-runner-local.ps1'
$harness = [System.IO.File]::ReadAllText($harnessPath)
$parserStart = $harness.IndexOf('function ConvertFrom-BreakDishBetterAuthTargetMarker', [StringComparison]::Ordinal)
$parserEnd = $harness.IndexOf('function Get-SafePostgreSqlStateCode', $parserStart, [StringComparison]::Ordinal)
if ($parserStart -lt 0 -or $parserEnd -le $parserStart) {
  throw 'The focused Better Auth marker parser could not be located.'
}
Invoke-Expression $harness.Substring($parserStart, $parserEnd - $parserStart)

$prefix = 'BREAKDISH_BETTER_AUTH_TARGET '
$valid = [ordered]@{
  version = 2
  status = 'verified'
  verified = $true
  urlTargetVerified = $true
  nodePostgresParsed = $true
  urlDatabasePathMatches = $true
  urlTlsVerifyFullMatches = $true
  urlCaPathMatches = $true
  expectedCaMaterialPresent = $true
  urlCaMaterialChecked = $true
  urlCaMaterialPresent = $true
  urlCaMaterialMatchesExpected = $true
  hostMatches = $true
  portMatches = $true
  databaseNameMatches = $true
  roleMatches = $true
  tlsVerifyFullMatches = $true
  trustedCertificateMatches = $true
  globalTlsVerificationEnabled = $true
  passwordlessMatches = $true
  passwordFileMatches = $true
}
$checks = [System.Collections.Generic.List[object]]::new()

function Assert-MarkerCase {
  param(
    [Parameter(Mandatory)][string] $Name,
    [AllowEmptyString()][string] $StandardOutput,
    [Parameter(Mandatory)][string] $ExpectedStatus,
    [AllowNull()][string] $ExpectedFailureCheck
  )

  $result = ConvertFrom-BreakDishBetterAuthTargetMarker -StandardOutput $StandardOutput
  $failureMatches = if ([string]::IsNullOrEmpty($ExpectedFailureCheck)) {
    [string]::IsNullOrEmpty([string]$result.failureCheck)
  } else {
    $result.failureCheck -ceq $ExpectedFailureCheck
  }
  if ($result.status -cne $ExpectedStatus -or -not $failureMatches) {
    throw "Marker contract case failed: $Name."
  }
  if ($result['failureCheck'] -and $result['failureCheck'] -notin @(
        'marker-not-found', 'marker-count', 'marker-json', 'marker-field-set', 'marker-required-field',
        'marker-header', 'marker-comparison-types', 'marker-stage-order', 'marker-status-consistency'
      )) {
    throw "Marker parser returned an unapproved failure code: $Name."
  }
  $checks.Add([pscustomobject]@{ name = $Name; status = $result.status; passed = $true })
}

$validJson = ConvertTo-Json -InputObject $valid -Compress -Depth 4
Assert-MarkerCase -Name 'valid-producer-compatible-shape' -StandardOutput ($prefix + $validJson) `
  -ExpectedStatus 'verified' -ExpectedFailureCheck $null

$nodeCommand = Get-Command -Name $NodeExecutable -CommandType Application -ErrorAction Stop
$targetModulePath = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\api\better-auth-connection-target.mjs'))
$markerModulePath = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\api\better-auth-target-marker.mjs'))
$producerSource = @'
import { pathToFileURL } from 'node:url';
const { summarizeBetterAuthConnectionTarget, combineBetterAuthTargetBoundaries } = await import(pathToFileURL(process.argv[1]).href);
const { emitBetterAuthConnectionTargetMarkerOnce } = await import(pathToFileURL(process.argv[2]).href);
const certificate = 'synthetic-test-certificate';
const effective = summarizeBetterAuthConnectionTarget({
  host: '127.0.0.1', port: 5432, database: 'breakdish_marker_test', user: 'postgres',
  ssl: { rejectUnauthorized: true, ca: certificate }, globalTlsVerificationEnabled: true,
  password: undefined, passwordFileMatches: true
}, {
  host: '127.0.0.1', port: 5432, database: 'breakdish_marker_test', role: 'postgres',
  tlsMode: 'verify-full', rootCertificate: certificate
});
const urlTarget = { verified: true, urlDatabasePathMatches: true, urlTlsVerifyFullMatches: true,
  urlCaPathMatches: true, expectedCaMaterialPresent: true, urlCaMaterialChecked: true,
  urlCaMaterialPresent: true, urlCaMaterialMatchesExpected: true };
emitBetterAuthConnectionTargetMarkerOnce(combineBetterAuthTargetBoundaries(urlTarget, effective, true));
'@
$producerOutput = (& $nodeCommand.Source --input-type=module -e $producerSource $targetModulePath $markerModulePath | Out-String).Trim()
if ($LASTEXITCODE -ne 0) { throw 'Synthetic JavaScript marker producer failed.' }
Assert-MarkerCase -Name 'actual-js-producer-contract' -StandardOutput $producerOutput `
  -ExpectedStatus 'verified' -ExpectedFailureCheck $null

Assert-MarkerCase -Name 'missing-marker' -StandardOutput 'ordinary cli output only' `
  -ExpectedStatus 'missing' -ExpectedFailureCheck 'marker-not-found'
Assert-MarkerCase -Name 'stderr-only-marker-is-not-accepted' -StandardOutput '' `
  -ExpectedStatus 'missing' -ExpectedFailureCheck 'marker-not-found'
Assert-MarkerCase -Name 'duplicate-markers' -StandardOutput (($prefix + $validJson) + "`n" + ($prefix + $validJson)) `
  -ExpectedStatus 'malformed' -ExpectedFailureCheck 'marker-count'
Assert-MarkerCase -Name 'invalid-json' -StandardOutput ($prefix + '{invalid') `
  -ExpectedStatus 'malformed' -ExpectedFailureCheck 'marker-json'

$extra = [ordered]@{} + $valid
$extra['unexpected'] = $true
Assert-MarkerCase -Name 'unexpected-field' -StandardOutput ($prefix + (ConvertTo-Json -InputObject $extra -Compress -Depth 4)) `
  -ExpectedStatus 'malformed' -ExpectedFailureCheck 'marker-field-set'

$badHeader = [ordered]@{} + $valid
$badHeader.version = 3
Assert-MarkerCase -Name 'invalid-header' -StandardOutput ($prefix + (ConvertTo-Json -InputObject $badHeader -Compress -Depth 4)) `
  -ExpectedStatus 'malformed' -ExpectedFailureCheck 'marker-header'

$badComparison = [ordered]@{} + $valid
$badComparison.hostMatches = 'true'
Assert-MarkerCase -Name 'invalid-comparison-type' -StandardOutput ($prefix + (ConvertTo-Json -InputObject $badComparison -Compress -Depth 4)) `
  -ExpectedStatus 'malformed' -ExpectedFailureCheck 'marker-comparison-types'

$inconsistent = [ordered]@{} + $valid
$inconsistent.status = 'mismatch'
$inconsistent.verified = $false
Assert-MarkerCase -Name 'inconsistent-status' -StandardOutput ($prefix + (ConvertTo-Json -InputObject $inconsistent -Compress -Depth 4)) `
  -ExpectedStatus 'malformed' -ExpectedFailureCheck 'marker-status-consistency'

$unknown = [ordered]@{} + $valid
$unknown.status = 'unknown'
$unknown.verified = $false
$unknown.nodePostgresParsed = $true
foreach ($key in @('hostMatches', 'portMatches', 'databaseNameMatches', 'roleMatches', 'tlsVerifyFullMatches',
    'trustedCertificateMatches', 'globalTlsVerificationEnabled', 'passwordlessMatches', 'passwordFileMatches')) {
  $unknown[$key] = $null
}
Assert-MarkerCase -Name 'valid-unknown-stays-fail-closed' -StandardOutput ($prefix + (ConvertTo-Json -InputObject $unknown -Compress -Depth 4)) `
  -ExpectedStatus 'unknown' -ExpectedFailureCheck $null

$preParse = [ordered]@{} + $valid
$preParse.status = 'mismatch'
$preParse.verified = $false
$preParse.urlTargetVerified = $false
$preParse.nodePostgresParsed = $false
$preParse.urlDatabasePathMatches = $false
foreach ($key in @('hostMatches', 'portMatches', 'databaseNameMatches', 'roleMatches', 'tlsVerifyFullMatches',
    'trustedCertificateMatches', 'globalTlsVerificationEnabled', 'passwordlessMatches', 'passwordFileMatches')) {
  $preParse[$key] = $null
}
Assert-MarkerCase -Name 'url-boundary-fails-before-node-postgres-parse' `
  -StandardOutput ($prefix + (ConvertTo-Json -InputObject $preParse -Compress -Depth 4)) `
  -ExpectedStatus 'mismatch' -ExpectedFailureCheck $null

$impossibleOrder = [ordered]@{} + $preParse
$impossibleOrder.nodePostgresParsed = $true
$impossibleOrder.hostMatches = $true
$impossibleOrder.portMatches = $true
$impossibleOrder.databaseNameMatches = $true
$impossibleOrder.roleMatches = $true
$impossibleOrder.tlsVerifyFullMatches = $true
$impossibleOrder.trustedCertificateMatches = $true
$impossibleOrder.globalTlsVerificationEnabled = $true
$impossibleOrder.passwordlessMatches = $true
$impossibleOrder.passwordFileMatches = $true
Assert-MarkerCase -Name 'rejects-post-parse-fields-after-url-boundary-failure' `
  -StandardOutput ($prefix + (ConvertTo-Json -InputObject $impossibleOrder -Compress -Depth 4)) `
  -ExpectedStatus 'malformed' -ExpectedFailureCheck 'marker-stage-order'

[ordered]@{
  success = $true
  checkCount = $checks.Count
  cases = @($checks)
  databaseConnectionAttempted = $false
  databaseMutationAttempted = $false
  rawMarkerOutputIncluded = $false
} | ConvertTo-Json -Compress -Depth 4
