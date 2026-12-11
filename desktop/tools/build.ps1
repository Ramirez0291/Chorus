# 构建桌面应用，只打印错误和警告（路径缩短成项目内相对路径）。
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File desktop/tools/build.ps1 [-Configuration Release]
param([string]$Configuration = 'Debug', [string]$Platform = 'x64')
$ErrorActionPreference = 'Stop'
$proj = Join-Path $PSScriptRoot '..\Chorus.Desktop\Chorus.Desktop.csproj' | Resolve-Path
$root = Split-Path $proj -Parent
$out = & dotnet build $proj -c $Configuration "-p:Platform=$Platform" -nologo -v:minimal 2>&1 | ForEach-Object { "$_" }
$code = $LASTEXITCODE
$seen = @{}
foreach ($line in $out) {
  if ($line -match '(error|warning) [A-Z]+[0-9]+') {
    $short = $line.Replace("$root\", '') -replace '\s*\[[^\]]+\.csproj\]$', ''
    if (-not $seen.ContainsKey($short)) { $seen[$short] = $true; $short }
  }
}
if ($code -eq 0) { "BUILD OK ($Configuration|$Platform)" } else { "BUILD FAILED ($($seen.Count) messages)" }
exit $code
