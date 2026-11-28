Set-StrictMode -Version Latest

$script:LocalPostgresEnvironmentNames = @(
  'PGHOST', 'PGHOSTADDR', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD', 'PGPASSFILE',
  'PGSERVICE', 'PGSERVICEFILE', 'PGSSLMODE', 'PGREQUIRESSL', 'PGSSLROOTCERT', 'PGSSLCERT',
  'PGSSLKEY', 'PGSSLCRL', 'PGSSLCRLDIR', 'PGCONNECT_TIMEOUT', 'PGTARGETSESSIONATTRS',
  'PGOPTIONS', 'PGAPPNAME', 'PGCHANNELBINDING', 'PGGSSENCMODE', 'PGKRBSRVNAME', 'PGSSLNEGOTIATION',
  'PGGSSLIB', 'PGCLIENTENCODING', 'PGDATESTYLE', 'PGTZ', 'PGGEQO', 'PGDATA'
)

$script:LocalPostgresIdentityFailureNames = @(
  'connection-query', 'database-name', 'data-directory', 'server-address', 'server-port',
  'listen-addresses', 'tls-disabled', 'target-database-name', 'target-database-state'
)

function Get-LocalPostgresEnvironmentNames {
  return @($script:LocalPostgresEnvironmentNames)
}

function Get-LocalPostgresIdentityFailureNames {
  return @($script:LocalPostgresIdentityFailureNames)
}

function New-LoopbackPsqlIdentityArguments {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory)][ValidateSet('127.0.0.1')][string] $HostAddress,
    [Parameter(Mandatory)][ValidateRange(1, 65535)][int] $Port,
    [Parameter(Mandatory)][ValidateNotNullOrEmpty()][string] $Sql
  )

  return @(
    '-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1',
    '-h', $HostAddress, '-p', [string]$Port, '-U', 'postgres', '-d', 'postgres', '-c', $Sql
  )
}

function Get-LocalPostgresServerAddressClass {
  [CmdletBinding()]
  param([AllowNull()] $Address)

  if ($null -eq $Address) { return 'null' }
  if ($Address -isnot [string]) { return 'invalid-type' }

  $parsedAddress = $null
  if (-not [System.Net.IPAddress]::TryParse($Address, [ref]$parsedAddress)) { return 'invalid' }
  if ($parsedAddress.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetworkV6 -and
      $parsedAddress.Equals([System.Net.IPAddress]::IPv6Loopback)) { return 'ipv6-loopback' }
  if ($parsedAddress.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork -and
      $parsedAddress.Equals([System.Net.IPAddress]::Loopback)) { return 'ipv4-loopback' }
  if ([System.Net.IPAddress]::IsLoopback($parsedAddress)) { return 'other-loopback' }
  return 'non-loopback'
}

function Get-LoopbackPostgresIdentityFailures {
  [CmdletBinding()]
  param(
    [AllowNull()] $Identity,
    [Parameter(Mandatory)][int] $ExitCode,
    [Parameter(Mandatory)][string] $ExpectedDataDirectory,
    [Parameter(Mandatory)][ValidateRange(1, 65535)][int] $ExpectedPort,
    [Parameter(Mandatory)][ValidateNotNullOrEmpty()][string] $TargetDatabaseName,
    [switch] $TargetDatabaseShouldExist
  )

  $failures = [System.Collections.Generic.List[string]]::new()
  if ($ExitCode -ne 0 -or $null -eq $Identity) {
    $failures.Add('connection-query')
    return @($failures.ToArray())
  }

  if ($Identity.database -isnot [string] -or $Identity.database -cne 'postgres') { $failures.Add('database-name') }

  $dataDirectoryMatches = $false
  if ($Identity.data_directory -is [string] -and -not [string]::IsNullOrWhiteSpace($Identity.data_directory)) {
    try {
      $actualDirectory = [System.IO.Path]::GetFullPath($Identity.data_directory).TrimEnd('\', '/')
      $expectedDirectory = [System.IO.Path]::GetFullPath($ExpectedDataDirectory).TrimEnd('\', '/')
      $dataDirectoryMatches = [string]::Equals($actualDirectory, $expectedDirectory, [StringComparison]::OrdinalIgnoreCase)
    } catch { $dataDirectoryMatches = $false }
  }
  if (-not $dataDirectoryMatches) { $failures.Add('data-directory') }

  if ($Identity.host -isnot [string] -or $Identity.host -cne '127.0.0.1') { $failures.Add('server-address') }
  $actualPort = 0
  $portMatches = $null -ne $Identity.port -and [int]::TryParse([string]$Identity.port, [ref]$actualPort) -and $actualPort -eq $ExpectedPort
  if (-not $portMatches) { $failures.Add('server-port') }
  if ($Identity.listen_addresses -isnot [string] -or $Identity.listen_addresses -cne '127.0.0.1') { $failures.Add('listen-addresses') }
  if ($Identity.tls -isnot [bool] -or $Identity.tls -ne $false) { $failures.Add('tls-disabled') }
  if ($Identity.target_database_name -isnot [string] -or $Identity.target_database_name -cne $TargetDatabaseName) { $failures.Add('target-database-name') }
  $expectedTargetExists = [bool]$TargetDatabaseShouldExist
  if ($Identity.target_database_exists -isnot [bool] -or $Identity.target_database_exists -ne $expectedTargetExists) { $failures.Add('target-database-state') }
  return @($failures.ToArray())
}

Export-ModuleMember -Function Get-LocalPostgresEnvironmentNames, Get-LocalPostgresIdentityFailureNames, New-LoopbackPsqlIdentityArguments, Get-LocalPostgresServerAddressClass, Get-LoopbackPostgresIdentityFailures
