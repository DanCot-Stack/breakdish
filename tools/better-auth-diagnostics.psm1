Set-StrictMode -Version Latest

function Get-BreakDishBetterAuthFailureDiagnostic {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory)][ValidateSet(
      'api-integration', 'migration-plain', 'migration-tls', 'migration-pre013',
      'migration-post013', 'migration-wrongstate', 'readonly-verifier',
      'local-backup-verifier', 'restore-helper', 'migration015-diagnostic',
      'guest-opponents-migration-019', 'guest-opponents-migration-020'
    )][string] $TargetKey,
    [AllowNull()][object] $ProcessExitCode,
    [Parameter(Mandatory)][bool] $ProcessStarted,
    [Parameter(Mandatory)][bool] $ProcessExitConfirmed,
    [AllowEmptyString()][string] $StandardOutput = '',
    [AllowEmptyString()][string] $StandardError = '',
    [AllowNull()][string] $FailureStage,
    [AllowNull()][string] $FailureCategory
  )

  $safeExitCode = if (($ProcessExitCode -is [int] -or $ProcessExitCode -is [long]) -and
    $ProcessExitCode -ge -1 -and $ProcessExitCode -le 255) { [int]$ProcessExitCode } else { $null }
  $allowedStages = @('process-start', 'stream-start', 'process-wait', 'process-timeout',
    'stream-drain', 'stream-read', 'stream-drain-timeout')
  $allowedFailureCategories = @('process-start-failed', 'process-timeout', 'process-output-timeout',
    'process-nonzero-exit', 'process-output-read-failed', 'process-wait-failed', 'other')
  $safeStage = if ($FailureStage -in $allowedStages) { $FailureStage } else { $null }
  $safeProcessFailureCategory = if ($FailureCategory -in $allowedFailureCategories) { $FailureCategory } else { $null }
  $stdoutPresent = -not [string]::IsNullOrEmpty($StandardOutput)
  $stderrPresent = -not [string]::IsNullOrEmpty($StandardError)
  $combinedOutput = $StandardOutput + [Environment]::NewLine + $StandardError

  # Extract only structured public error codes. Never return raw output, query text,
  # URLs, role names, arguments, exception messages, or file paths.
  $sqlState = $null
  $sqlStateMatch = [regex]::Match($combinedOutput,
    '(?im)(?:\bSQLSTATE\b|\bcode\b)\s*[:=]?\s*[^A-Z0-9]{0,4}([0-9A-Z]{5})\b')
  if ($sqlStateMatch.Success) { $sqlState = $sqlStateMatch.Groups[1].Value.ToUpperInvariant() }

  $systemCode = $null
  $safeSystemCodes = @(
    'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EAI_AGAIN', 'EHOSTUNREACH',
    'ENETUNREACH', 'ENOTFOUND', 'EPIPE', 'ETIMEDOUT', 'ERR_SOCKET_CLOSED',
    'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'CERT_UNTRUSTED',
    'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE'
  )
  $systemCodePattern = '(?i)\b(' + (($safeSystemCodes | ForEach-Object { [regex]::Escape($_) }) -join '|') + ')\b'
  $systemCodeMatch = [regex]::Match($combinedOutput, $systemCodePattern)
  if ($systemCodeMatch.Success) { $systemCode = $systemCodeMatch.Groups[1].Value.ToUpperInvariant() }

  $failureCategorySafe = if ($sqlState) { 'postgresql-error-code' }
    elseif ($systemCode) { 'client-system-error-code' }
    elseif (-not $stdoutPresent -and -not $stderrPresent) { 'no-process-output' }
    elseif (-not $ProcessStarted) { 'process-not-started' }
    else { 'unclassified-process-error' }

  $status = if ($ProcessExitConfirmed -and $null -ne $safeExitCode) { 'process-exited' }
    elseif ($ProcessStarted) { 'process-outcome-unconfirmed' }
    else { 'process-not-started' }

  return [ordered]@{
    status = $status
    operation = 'better-auth-cli-migrate'
    target = $TargetKey
    processStarted = $ProcessStarted
    processExitConfirmed = $ProcessExitConfirmed
    processExitCode = $safeExitCode
    stdoutPresent = $stdoutPresent
    stderrPresent = $stderrPresent
    failureCategory = $failureCategorySafe
    postgresSqlState = $sqlState
    clientSystemCode = $systemCode
    processFailureStage = $safeStage
    processFailureCategory = $safeProcessFailureCategory
  }
}

Export-ModuleMember -Function Get-BreakDishBetterAuthFailureDiagnostic
