param(
  [Parameter(Mandatory = $true)][ValidateSet('protect', 'unprotect')][string]$Mode,
  [Parameter(Mandatory = $true)][string]$Path
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security

$protected = $null
$plain = $null
try {
  if ($Mode -eq 'protect') {
    $b64 = [Console]::In.ReadToEnd().Trim()
    if (-not $b64) { throw 'Empty secret payload' }
    $plain = [Convert]::FromBase64String($b64)
    $protected = [Security.Cryptography.ProtectedData]::Protect($plain, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
    $dir = Split-Path -Parent $Path
    if ($dir -and -not (Test-Path $dir)) {
      New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    [IO.File]::WriteAllBytes($Path, $protected)
  } else {
    $protected = [IO.File]::ReadAllBytes($Path)
    $plain = [Security.Cryptography.ProtectedData]::Unprotect($protected, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
    [Console]::Out.Write([Convert]::ToBase64String($plain))
  }
} finally {
  if ($plain) { [Array]::Clear($plain, 0, $plain.Length) }
  if ($protected) { [Array]::Clear($protected, 0, $protected.Length) }
}
