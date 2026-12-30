# Exercises a packaged NSIS installer in a disposable Windows runner with a clean profile.
param(
    [Parameter(Mandatory)][string]$Setup,
    [Parameter(Mandatory)][ValidateSet('x64', 'arm64')][string]$Arch
)
$ErrorActionPreference = 'Stop'
$Setup = (Resolve-Path -LiteralPath $Setup).Path
$pkg = Get-Content package.json -Raw | ConvertFrom-Json
# The pinned builder computes this GUID from appId. Keep the test independent of the product branch.
$identity = @'
const { createRequire } = require('node:module');
const { appId, products, slug } = require('./app/product.cjs');
const builder = createRequire(require.resolve('electron-builder'));
const { UUID } = createRequire(builder.resolve('app-builder-lib'))('builder-util-runtime');
const guid = UUID.v5(appId, UUID.parse('50e065bc-3134-11e6-9bab-38c9862bdaf3'));
const other = 'io.github.rtmhjx.' + products.find(value => value !== slug);
console.log(JSON.stringify({ appId, guid, other }));
'@ | node --input-type=commonjs - | ConvertFrom-Json
if (-not ($identity.guid -and $env:RUNNER_TEMP)) { throw 'Use an isolated Windows runner with Node and pnpm dependencies.' }
$product = $pkg.productName
$appId = $identity.appId
$root = Join-Path $env:RUNNER_TEMP ($product + ' installer ' + [guid]::NewGuid())
$install = Join-Path $root 'app'
$state = Join-Path $install '.coopanion-update'
$exe = Join-Path $install "$product.exe"
$data = Join-Path $install 'data'
$notice = Join-Path $data 'logs\last-update-error.txt'
$uninstaller = Join-Path $install "Uninstall $product.exe"
$installKey = "HKCU:\Software\$($identity.guid)"
$uninstallKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$($identity.guid)"
$desktop = [Environment]::GetFolderPath('DesktopDirectory')
$shortcut = Join-Path $desktop "$product.lnk"
$programMarker = Join-Path $install 'resources\app\tina-product'
$dataMarker = Join-Path $data '.tina-product'
if ((Test-Path $installKey) -or (Test-Path $uninstallKey) -or (Test-Path -LiteralPath $shortcut) -or
    (Test-Path -LiteralPath "$env:LOCALAPPDATA\$product") -or $env:CORTICO_COMPANION_DATA) {
    throw 'The Windows runner already has application state.'
}

function Write-Owner([string]$Path, [string]$Owner = $appId) {
    [IO.File]::WriteAllText($Path, "$Owner`n", [Text.UTF8Encoding]::new($false))
}

function Install([switch]$QuoteDirectory, [switch]$Manual, [string]$Target = $install) {
    $directoryArgument = "/D=$Target"
    if ($QuoteDirectory) { $directoryArgument = '"' + $directoryArgument + '"' }
    $arguments = "/S --no-desktop-shortcut $directoryArgument"
    if (-not $Manual) { $arguments = "--updated $arguments" }
    $process = Start-Process -FilePath $Setup -ArgumentList $arguments -Wait -PassThru
    return $process.ExitCode
}

function Wait-For([scriptblock]$Condition, [string]$Failure) {
    $watch = [Diagnostics.Stopwatch]::StartNew()
    while (-not (& $Condition)) {
        if ($watch.Elapsed.TotalSeconds -ge 30) { throw $Failure }
        Start-Sleep -Milliseconds 250
    }
}

function Assert-Exit([int]$Code, [bool]$Success) {
    if (($Code -eq 0) -ne $Success) { throw "Unexpected installer exit code $Code" }
}

function Assert-Preserved {
    if ((Get-Content -LiteralPath "$data\memory.txt") -ne 'user data' -or
        (Get-Content -LiteralPath "$install\notes.txt") -ne 'user file') {
        throw 'The installer changed a user file.'
    }
}

function Assert-Blocked([string]$Directory) {
    function Snapshot {
        Get-ChildItem -LiteralPath $Directory -Recurse -Force | Sort-Object FullName | ForEach-Object {
            if ($_.PSIsContainer) { $_.FullName }
            else { $_.FullName + ' ' + (Get-FileHash -LiteralPath $_.FullName).Hash }
        }
    }
    $before = @(Snapshot)
    Assert-Exit (Install -Target $Directory) $false
    Assert-Exit (Install -Manual -Target $Directory) $false
    if (Compare-Object $before @(Snapshot)) { throw 'An installation attempt changed an unrelated directory.' }
}

New-Item -ItemType Directory -Path $root | Out-Null
try {
    # Only a test derives the expected digest locally. Deployment uses a trusted release record.
    $stream = [IO.File]::OpenRead($Setup)
    $hash = [Security.Cryptography.SHA512]::Create()
    try { $digest = [Convert]::ToBase64String($hash.ComputeHash($stream)) }
    finally { $stream.Dispose(); $hash.Dispose() }
    $options = @{ Product = $pkg.name; Version = $pkg.version; Arch = $Arch; File = $Setup; Sha512 = $digest; VerifyOnly = $true }
    & .\installer\install.ps1 @options
    $options.Sha512 = [Convert]::ToBase64String([byte[]]::new(64))
    $rejected = $false
    try { & .\installer\install.ps1 @options }
    catch { $rejected = $true }
    if (-not $rejected) { throw 'A digest from another release passed verification.' }

    $other = Join-Path $root 'foreign'
    $otherApp = Join-Path $other 'resources\app'
    $otherData = Join-Path $other 'data'
    New-Item -ItemType Directory -Path "$otherData\home\companion", "$otherApp\core" -Force | Out-Null
    Set-Content -LiteralPath "$otherData\home\companion\deployment.json" -Value '{"bot":"cormini"}'
    Set-Content -LiteralPath "$otherApp\core\companion.ts" -Value 'other program'
    Assert-Blocked $other
    $orphan = Join-Path $other '.coopanion-update'
    New-Item -ItemType Directory -Path $orphan | Out-Null
    Write-Owner "$orphan\owned"
    Assert-Blocked $other
    Remove-Item -LiteralPath $orphan -Recurse -Force
    Write-Owner "$otherApp\tina-product" $identity.other
    Write-Owner "$otherData\.tina-product" $identity.other
    Assert-Blocked $other

    # An update requires an installation. A first install can use a fresh directory with spaces.
    Assert-Exit (Install -QuoteDirectory) $false
    Assert-Exit (Install -Manual -QuoteDirectory) $true
    if (Test-Path -LiteralPath $shortcut) { throw 'A suppressed desktop shortcut was created.' }
    foreach ($file in @($programMarker, $dataMarker)) {
        if ([IO.File]::ReadAllText($file) -cne "$appId`n") { throw "Missing product identity in $file" }
    }
    if (Test-Path -LiteralPath "$install\.coopanion-update-cleanup") {
        throw 'The successful installation left its retired transaction.'
    }
    $deployment = Join-Path $data 'home\companion'
    $resources = Join-Path $install 'resources'
    New-Item -ItemType Directory -Path $deployment -Force | Out-Null
    Set-Content -LiteralPath "$data\memory.txt" -Value 'user data'
    Set-Content -LiteralPath "$install\notes.txt" -Value 'user file'
    Set-Content -LiteralPath "$deployment\deployment.json" -Value '{"bot":"cormini"}'
    Set-Content -LiteralPath "$deployment\config.json" -Value '{"companion":{"telemetry":false,"autoUpdate":false}}'
    $exeHash = (Get-FileHash -LiteralPath $exe).Hash
    $loader = Join-Path $install 'resources\app\node_modules\tsx\dist\loader.mjs'

    foreach ($file in @($programMarker, $dataMarker)) {
        Write-Owner $file $identity.other
        Assert-Exit (Install) $false
        $denied = Start-Process -FilePath $uninstaller -ArgumentList "/S _?=$install" -Wait -PassThru
        Assert-Exit $denied.ExitCode $false
        if ([IO.File]::ReadAllText($file) -cne "$($identity.other)`n") { throw 'The conflicting identity changed.' }
        Write-Owner $file
    }
    $nestedMarker = Join-Path $deployment '.tina-product'
    Write-Owner $nestedMarker $identity.other
    Assert-Exit (Install) $false
    if ([IO.File]::ReadAllText($nestedMarker) -cne "$($identity.other)`n") { throw 'The nested identity changed.' }
    Remove-Item -LiteralPath $nestedMarker
    foreach ($dir in @($state, "$state-cleanup")) {
        New-Item -ItemType Directory -Path "$dir\old" | Out-Null
        Set-Content -LiteralPath "$dir\old\sentinel" -Value 'keep'
        Write-Owner "$dir\owned" $identity.other
        Assert-Exit (Install) $false
        if ((Get-Content -LiteralPath "$dir\old\sentinel") -ne 'keep') { throw 'A foreign transaction was modified.' }
        Remove-Item -LiteralPath $dir -Recurse -Force
    }
    Set-Content -LiteralPath $state -Value 'occupied'
    Assert-Exit (Install) $false
    if ((Get-FileHash -LiteralPath $exe).Hash -ne $exeHash -or -not (Test-Path -LiteralPath $loader) -or
        (Test-Path -LiteralPath $notice) -or (Test-Path -LiteralPath "$data\logs\installer.log")) {
        throw 'A rejected directory was modified.'
    }
    Remove-Item -LiteralPath $state
    Assert-Preserved

    # Only the original branch has an unmarked historical NSIS release.
    Remove-Item -LiteralPath $programMarker, $dataMarker
    if ($pkg.name -eq 'tina-self-evolution') {
        Assert-Exit (Install) $true
    } else {
        Assert-Exit (Install) $false
        Write-Owner $programMarker
        Write-Owner $dataMarker
    }
    Assert-Preserved

    # A staged transaction reaches the process check before unpacking. The app
    # process outlives the former 3 s wait, then exits during the updater's grace period.
    $hold = Join-Path $root 'hold.cjs'
    $ready = Join-Path $root 'running'
    Set-Content -LiteralPath $hold -Value 'require("node:fs").writeFileSync(process.argv[2], "ready"); setTimeout(() => {}, 10000);'
    New-Item -ItemType Directory -Path "$state\old", "$state\new" | Out-Null
    Write-Owner "$state\owned"
    $env:ELECTRON_RUN_AS_NODE = '1'
    try {
        $closing = Start-Process -FilePath $exe -ArgumentList ('"{0}" "{1}"' -f $hold, $ready) -PassThru
    } finally {
        Remove-Item Env:ELECTRON_RUN_AS_NODE
    }
    Wait-For { Test-Path -LiteralPath $ready } 'The updater wait fixture did not start.'

    # Windows denies a rename when a file is open without FILE_SHARE_DELETE.
    $locked = [IO.File]::Open("$install\icudtl.dat", 'Open', 'Read', 'Read')
    try {
        Assert-Exit (Install) $false
        if ((Get-FileHash -LiteralPath $exe).Hash -ne $exeHash -or -not (Test-Path -LiteralPath $loader)) {
            throw 'The installer did not restore the files it had already moved.'
        }
        Assert-Preserved
    } finally {
        $locked.Dispose()
        if (-not $closing.HasExited) { Stop-Process -InputObject $closing }
    }
    if (Test-Path -LiteralPath $state) { throw 'The rollback did not finish.' }
    if ((Get-Content -LiteralPath "$data\logs\installer.log" -Tail 1) -notmatch 'stage=back up previous files file=icudtl.dat result=rollback complete move=icudtl.dat error=32$') {
        throw 'The expected sharing violation did not cause the rollback.'
    }

    $failure = @(Get-Content -LiteralPath $notice)
    if ($failure.Count -ne 3 -or $failure[0] -ne $install -or $failure[1] -ne $pkg.version -or $failure[2] -cne $appId) {
        throw 'The quiet failure did not record its installation and target version.'
    }

    # Disk state after an interruption between moving the old files and publishing
    # the whole new version. Lock one backup to interrupt the recovery itself.
    $old = Join-Path $state 'old'
    $new = Join-Path $state 'new'
    New-Item -ItemType Directory -Path $old, $new | Out-Null
    foreach ($line in Get-Content installer/program-files.nsh) {
        if ($line -match '^\s+!insertmacro \$\{OP\} "([^"]+)"$') {
            $name = $Matches[1].Replace('${APP_EXECUTABLE_FILENAME}', "$product.exe").Replace('${UNINSTALL_FILENAME}', "Uninstall $product.exe")
            $entry = Join-Path $install $name
            if (Test-Path -LiteralPath $entry) { Move-Item -LiteralPath $entry -Destination $old }
        }
    }
    Write-Owner "$state\owned"
    Set-Content -LiteralPath "$state\apply" -Value '1'
    Set-Content -LiteralPath "$install\snapshot_blob.bin" -Value 'partially applied file'
    $locked = [IO.File]::Open("$old\icudtl.dat", 'Open', 'Read', 'Read')
    try {
        Assert-Exit (Install) $false
        if (-not (Test-Path -LiteralPath "$state\restore")) {
            throw 'The installer did not finish moving the partial new version out of the way.'
        }
        if ((Get-FileHash -LiteralPath "$old\$product.exe").Hash -ne $exeHash) {
            throw 'The interrupted recovery changed the executable in the backup.'
        }
        if ((Get-Content -LiteralPath "$data\logs\installer.log" -Tail 1) -notmatch 'stage=recover interrupted installation file=icudtl.dat result=recovery pending move=\.coopanion-update\\old\\icudtl.dat error=32$') {
            throw 'The installer went on after the recovery failed to move a file.'
        }
        Assert-Preserved
    } finally {
        $locked.Dispose()
    }
    Assert-Exit (Install) $true
    if (Test-Path -LiteralPath $state) { throw 'The installer left a transaction after a successful retry.' }
    if (Test-Path -LiteralPath $notice) { throw 'The successful install left an obsolete failure notice.' }
    Assert-Preserved

    # The registered previous uninstaller rejects the arguments from a legacy upgrade.
    # Setup replaces the registered file and the running app through the transaction.
    if ((Get-ItemProperty $installKey).InstallLocation -ne $install -or
        (Get-ItemProperty $uninstallKey).UninstallString -notlike ('"{0}"*' -f $uninstaller)) {
        throw 'The previous install is missing its uninstall registration.'
    }
    Copy-Item -LiteralPath "$env:SystemRoot\System32\where.exe" -Destination $uninstaller -Force
    $app = Start-Process -FilePath $exe -PassThru
    try {
        Wait-For {
            Test-Path -LiteralPath "$data\logs\core.log"
        } 'The installed application did not start its Core.'
        Assert-Exit (Install -Manual) $true
        if (-not $app.HasExited) { throw 'The application did not exit for the manual upgrade.' }
        Assert-Preserved
    } finally {
        if (-not $app.HasExited) { Stop-Process -InputObject $app }
    }

    $env:ELECTRON_RUN_AS_NODE = '1'
    try {
        $script = (Resolve-Path scripts/check-native.cjs).Path
        $check = Start-Process -FilePath $exe -ArgumentList ('"{0}" "{1}\resources\app" {2}' -f $script, $install, $Arch) -Wait -PassThru -RedirectStandardOutput "$root\native.out" -RedirectStandardError "$root\native.err"
        Get-Content "$root\native.out", "$root\native.err"
        if ($check.ExitCode -ne 0) { throw "Native dependencies failed to load on $Arch" }
        $boot = (Resolve-Path tests/boot-installed-core.cjs).Path
        $check = Start-Process -FilePath $exe -ArgumentList ('"{0}" "{1}\resources\app" "{2}\boot"' -f $boot, $install, $root) -Wait -PassThru -RedirectStandardOutput "$root\boot.out" -RedirectStandardError "$root\boot.err"
        Get-Content "$root\boot.out", "$root\boot.err"
        if ($check.ExitCode -ne 0) { throw "The installed Core failed on $Arch" }
    } finally {
        Remove-Item Env:ELECTRON_RUN_AS_NODE
    }

    $uninstall = Start-Process -FilePath $uninstaller -ArgumentList '/S /KEEP_APP_DATA' -Wait -PassThru
    if ($uninstall.ExitCode -ne 0 -or (Test-Path -LiteralPath $exe)) { throw 'Uninstall failed.' }
    Assert-Preserved
    if ([IO.File]::ReadAllText($dataMarker) -cne "$appId`n") { throw 'Uninstall lost the data identity.' }
    if ((Test-Path $installKey) -or (Test-Path $uninstallKey)) { throw 'Uninstall left the registry entries.' }
} catch {
    Get-Content -LiteralPath "$data\logs\installer.log" -ErrorAction SilentlyContinue
    Get-Content -LiteralPath "$data\logs\core.log" -Tail 60 -ErrorAction SilentlyContinue
    foreach ($path in @($install, $state, $old, $new, "$install\.coopanion-update-cleanup")) {
        if ($path -and (Test-Path -LiteralPath $path -PathType Container)) {
            Write-Host "$path"
            Get-ChildItem -LiteralPath $path -Force -Name
        }
    }
    throw
} finally {
    Remove-Item -LiteralPath $root -Recurse -Force
}
