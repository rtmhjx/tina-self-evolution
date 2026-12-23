# Run only the local CooDock fixture, using the vendored Cortico and repository dependencies.
$ErrorActionPreference = 'Stop'
$repository = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../../..')).Path
Push-Location $repository
try {
    & node 'node_modules/vitest/vitest.mjs' run --config 'packages/cortico-world-milkcoo-app/test/vitest.core.config.mjs' --configLoader runner
    $result = $LASTEXITCODE
} finally {
    Pop-Location
}
exit $result
