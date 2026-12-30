# Local installation. Obtain the SHA-512 value independently from a verified Tina release.
# ProductVersion in the NSIS string table carries SemVer. Windows FileVersion may include a build number.
[CmdletBinding()]
param(
    [ValidateSet('tina-self-evolution', 'tina-learning', 'tina-personal')][string]$Product,
    [string]$Version,
    [ValidateSet('x64', 'arm64')][string]$Arch,
    [string]$File,
    [string]$Sha512,
    [switch]$VerifyOnly
)
$ErrorActionPreference = 'Stop'
if (-not ($Product -and $Version -and $Arch -and $File -and $Sha512)) {
    throw 'Use a local installer and a trusted SHA-512 from the verified release. Run .\installer\install.ps1 -Product <slug> -Version <semver> -Arch x64|arm64 -File <Setup.exe> -Sha512 <base64> [-VerifyOnly].'
}
$names = @{
    'tina-self-evolution' = 'Tina Self Evolution'
    'tina-learning' = 'Tina Learning'
    'tina-personal' = 'Tina Personal'
}
if ($Version -cnotmatch '\A(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}(?:-(?:beta|rc|tina)\.(?:0|[1-9][0-9]{0,8}))?\z') {
    throw 'Invalid release version.'
}
if ($Sha512 -cnotmatch '\A[A-Za-z0-9+/]{86}==\z') { throw 'Expected the verified SHA-512 in Base64.' }

$asset = Get-Item -LiteralPath $File -Force
$suffix = if ($Arch -eq 'arm64') { '-arm64' } else { '' }
$expected = "${Product}-Setup-${Version}${suffix}.exe"
if ($asset -isnot [System.IO.FileInfo] -or $asset.Name -cne $expected -or
    ($asset.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -or $asset.Length -lt 1 -or $asset.Length -gt 4GB) {
    throw "Expected a regular file named $expected."
}

# Hold the file open without sharing writes or deletes until the installer finishes.
$stream = [System.IO.File]::Open($asset.FullName, 'Open', 'Read', 'Read')
try {
    $hash = [System.Security.Cryptography.SHA512]::Create()
    try { $actual = [Convert]::ToBase64String($hash.ComputeHash($stream)) }
    finally { $hash.Dispose() }
    if ($actual -cne $Sha512) { throw 'The selected file does not match the trusted release.' }

    $details = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($asset.FullName)
    if ($details.ProductName -cne $names[$Product] -or $details.ProductVersion -cne $Version) {
        throw 'The installer product or version differs from the requested release.'
    }
    if ($VerifyOnly) { Write-Output "Verified $expected"; return }
    $process = Start-Process -FilePath $asset.FullName -Wait -PassThru
    if ($process.ExitCode -ne 0) { throw "Setup exited with code $($process.ExitCode)." }
} finally {
    $stream.Dispose()
}
