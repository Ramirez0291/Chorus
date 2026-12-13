# Build a self-contained portable Windows release archive for Chorus.
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File desktop/tools/package-release.ps1 -Version v0.2.0-beta.1
param(
  [string]$Version = '',
  [ValidateSet('x64', 'ARM64')]
  [string]$Platform = 'x64',
  [switch]$FrameworkDependent,
  [string]$OutputDir = 'release',
  [switch]$SkipBuild
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$proj = Join-Path $root 'desktop\Chorus.Desktop\Chorus.Desktop.csproj'
$pkgJsonPath = Join-Path $root 'package.json'
$pkgLockPath = Join-Path $root 'package-lock.json'

if ([string]::IsNullOrWhiteSpace($Version)) {
  $pkg = Get-Content $pkgJsonPath -Raw | ConvertFrom-Json
  $Version = "v$($pkg.version)"
}

$tagName = if ($Version.StartsWith('v')) { $Version } else { "v$Version" }
$semver = $tagName.TrimStart('v')
$rid = if ($Platform -eq 'ARM64') { 'win-arm64' } else { 'win-x64' }
$selfContained = if ($FrameworkDependent) { 'false' } else { 'true' }

$outRoot = if ([System.IO.Path]::IsPathRooted($OutputDir)) { $OutputDir } else { Join-Path $root $OutputDir }
New-Item -ItemType Directory -Force -Path $outRoot | Out-Null

$stageParent = Join-Path $outRoot "_stage-$rid"
$stageDir = Join-Path $stageParent 'Chorus'
if (Test-Path $stageParent) {
  Remove-Item -Recurse -Force $stageParent
}
New-Item -ItemType Directory -Force -Path $stageDir | Out-Null

Push-Location $root
try {
  if (-not $SkipBuild) {
    Write-Host 'Building Chorus TypeScript core (npm run build)...'
    & npm run build
    if ($LASTEXITCODE -ne 0) { throw "npm run build failed with exit code $LASTEXITCODE" }
  }

  if (-not (Test-Path (Join-Path $root 'dist\cli\index.js'))) {
    throw 'dist\cli\index.js not found. Run npm run build first.'
  }

  Write-Host "Publishing Chorus.Desktop ($rid, self-contained=$selfContained, version=$semver)..."
  & dotnet publish $proj `
    -c Release `
    "-p:Platform=$Platform" `
    -r $rid `
    --self-contained $selfContained `
    "-p:Version=$semver" `
    -p:DebugType=none `
    -p:DebugSymbols=false `
    -o $stageDir `
    -nologo `
    -v:minimal
  if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed with exit code $LASTEXITCODE" }

  Write-Host 'Staging Chorus CLI runtime (dist, package.json, production node_modules)...'
  Copy-Item -Recurse -Force (Join-Path $root 'dist') (Join-Path $stageDir 'dist')
  Copy-Item -Force $pkgJsonPath (Join-Path $stageDir 'package.json')
  if (Test-Path $pkgLockPath) {
    Copy-Item -Force $pkgLockPath (Join-Path $stageDir 'package-lock.json')
  }
  foreach ($doc in @('LICENSE', 'README.md')) {
    $docPath = Join-Path $root $doc
    if (Test-Path $docPath) {
      Copy-Item -Force $docPath (Join-Path $stageDir $doc)
    }
  }

  Push-Location $stageDir
  try {
    if (Test-Path (Join-Path $stageDir 'package-lock.json')) {
      & npm ci --omit=dev --ignore-scripts --no-audit --no-fund
    } else {
      & npm install --omit=dev --ignore-scripts --no-audit --no-fund
    }
    if ($LASTEXITCODE -ne 0) { throw "Installing production node_modules failed with exit code $LASTEXITCODE" }
  } finally {
    Pop-Location
  }

  Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path $stageDir 'package-lock.json')
  Get-ChildItem -Path $stageDir -Filter '*.pdb' -Recurse -ErrorAction SilentlyContinue | Remove-Item -Force

  # Sanity checks on staged bundle
  foreach ($req in @('Chorus.exe', 'dist\cli\index.js', 'package.json', 'node_modules\@modelcontextprotocol\sdk\package.json', 'Assets\flow\index.html')) {
    $full = Join-Path $stageDir $req
    if (-not (Test-Path $full)) {
      throw "Packaged bundle is missing required file: $req"
    }
  }

  $zipName = "Chorus-$tagName-$rid.zip"
  $zipPath = Join-Path $outRoot $zipName
  if (Test-Path $zipPath) {
    Remove-Item -Force $zipPath
  }

  Write-Host "Creating archive $zipName..."
  [System.IO.Compression.ZipFile]::CreateFromDirectory(
    $stageDir,
    $zipPath,
    [System.IO.Compression.CompressionLevel]::Optimal,
    $true
  )

  $hash = (Get-FileHash -Path $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
  $sumFile = Join-Path $outRoot "SHA256SUMS-$rid.txt"
  "$hash  $zipName" | Set-Content -Path $sumFile -Encoding ascii

  $sizeMb = [Math]::Round((Get-Item $zipPath).Length / 1MB, 2)
  Write-Host "Done: $zipPath ($sizeMb MB)"
  Write-Host "SHA256: $hash"
} finally {
  Pop-Location
  if (Test-Path $stageParent) {
    Remove-Item -Recurse -Force $stageParent
  }
}
