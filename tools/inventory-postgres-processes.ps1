[CmdletBinding()]
param(
  [Parameter(Mandatory)][string] $ExpectedExecutable,
  [Parameter(Mandatory)][string] $ExpectedIdentitySid
)

$ErrorActionPreference = 'Stop'
$response = [ordered]@{
  ProtocolVersion = 1
  PowerShellMajorVersion = $PSVersionTable.PSVersion.Major
  IdentityMatches = $false
  IsElevated = $null
  QueryAvailable = $false
  ProcessCount = $null
  AllIdentityReadable = $false
  Processes = @()
  SafeToProceed = $false
  FailureCategory = 'execution-context-mismatch'
}

try {
  if ($PSVersionTable.PSVersion.Major -ne 5) { throw 'wrong-powershell-host' }
  $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
  $response.IdentityMatches = [string]::Equals(
    [string]$identity.User.Value, $ExpectedIdentitySid, [StringComparison]::OrdinalIgnoreCase
  )
  $principal = [System.Security.Principal.WindowsPrincipal]::new($identity)
  $response.IsElevated = $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
  if (-not $response.IdentityMatches -or $response.IsElevated) { throw 'wrong-execution-identity' }

  Import-Module -Name (Join-Path $PSScriptRoot 'safe-process-lifecycle.psm1') -Force
  $inventory = Get-BreakDishPostgresProcessInventory -ExpectedExecutable $ExpectedExecutable
  $response.QueryAvailable = [bool]$inventory.QueryAvailable
  $response.ProcessCount = $inventory.ProcessCount
  $response.AllIdentityReadable = [bool]$inventory.AllIdentityReadable
  $response.Processes = @($inventory.Processes)
  $response.SafeToProceed = [bool]$inventory.SafeToProceed
  $response.FailureCategory = $inventory.FailureCategory
} catch {
  # Emit only a stable, allowlisted reason. Never return an exception message, path or process data.
  if ($_.Exception.Message -eq 'wrong-powershell-host' -or $_.Exception.Message -eq 'wrong-execution-identity') {
    $response.FailureCategory = 'execution-context-mismatch'
  } elseif ($_.Exception.GetType().FullName -eq 'System.Management.Automation.CommandNotFoundException') {
    $response.FailureCategory = 'cim-cmdlet-unavailable'
  } else {
    $response.FailureCategory = 'inventory-helper-failed'
  }
}

Write-Output ($response | ConvertTo-Json -Compress -Depth 6)
if ($response.IdentityMatches -and $response.IsElevated -eq $false -and
    $response.QueryAvailable -and $response.AllIdentityReadable -and $response.SafeToProceed) {
  exit 0
}
exit 2
