# Build the tiny Windows clipboard sequence-number watcher helper (tools/ClipWatch.cs).
# Output: vendor/tools/ClipWatch.exe (gitignored; rebuilt by scripts/fetch-deps.mjs).
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$src = Join-Path $root 'tools\ClipWatch.cs'
$outDir = Join-Path $root 'vendor\tools'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$out = Join-Path $outDir 'ClipWatch.exe'
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { throw "csc.exe not found: $csc" }
& $csc /nologo /optimize+ /target:exe "/out:$out" $src
if ($LASTEXITCODE -ne 0) { throw "csc failed with exit code $LASTEXITCODE" }
Write-Host "built $out"
