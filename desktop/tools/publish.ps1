# 发布桌面应用：先构建 Chorus 本体（dist），再把桌面应用发布到 desktop\publish，双击里面的 Chorus.exe 就能用。
# 用法：npm run desktop   （或 powershell -NoProfile -ExecutionPolicy Bypass -File desktop/tools/publish.ps1）
param([string]$Platform = 'x64')
$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$proj = Join-Path $root 'desktop\Chorus.Desktop\Chorus.Desktop.csproj'
$out = Join-Path $root 'desktop\publish'
$rid = if ($Platform -eq 'ARM64') { 'win-arm64' } else { 'win-x64' }

# 正在运行的这一份会锁住 bin/ 或 publish/ 里的文件：先关掉（只关本仓库 desktop 目录里的进程）
$desktopRoot = Join-Path $root 'desktop'
Get-Process Chorus -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($desktopRoot, [StringComparison]::OrdinalIgnoreCase) } | ForEach-Object {
  Write-Host "关闭正在运行的 Chorus（pid $($_.Id)）"
  $_ | Stop-Process -Force
}

Push-Location $root
try {
  Write-Host '构建 Chorus 本体（npm run build）…'
  & npm run build --silent
  if ($LASTEXITCODE -ne 0) { throw 'npm run build 失败' }
  Write-Host "发布桌面应用到 $out …"
  & dotnet publish $proj -c Release "-p:Platform=$Platform" -r $rid --self-contained false -o $out -nologo -v:minimal
  if ($LASTEXITCODE -ne 0) { throw 'dotnet publish 失败' }
} finally {
  Pop-Location
}
Write-Host ''
Write-Host "好了：双击 $out\Chorus.exe 打开。"
Write-Host '第一次打开后，在「设置」里点「添加到开始菜单」，再打开「开机时启动」，以后就不用再碰命令行了。'
