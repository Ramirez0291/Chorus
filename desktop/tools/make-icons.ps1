# 生成 Chorus 桌面应用的图标：深色圆角底板上三根落日色竖条（三家 Agent 的三个声部）。
# attention 版本在右上角加一个红点，托盘里有事等你处理时用。
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File desktop/tools/make-icons.ps1
param([string]$OutDir = (Join-Path $PSScriptRoot '..\Chorus.Desktop\Assets'))

Add-Type -AssemblyName System.Drawing
$ErrorActionPreference = 'Stop'

function New-Color([string]$hex) { [System.Drawing.ColorTranslator]::FromHtml($hex) }

$tile = New-Color '#14121a'
$rim = New-Color '#3d3747'
$bars = @(
  @{ color = (New-Color '#ffb800'); height = 0.40 },
  @{ color = (New-Color '#ff7a00'); height = 0.58 },
  @{ color = (New-Color '#ff3b14'); height = 0.30 }
)
$badge = New-Color '#ff3b14'

function New-RoundRect([single]$x, [single]$y, [single]$w, [single]$h, [single]$r) {
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = [Math]::Min($r * 2, [Math]::Min($w, $h))
  if ($d -le 0) { $p.AddRectangle((New-Object System.Drawing.RectangleF($x, $y, $w, $h))); return $p }
  $p.AddArc($x, $y, $d, $d, 180, 90)
  $p.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
  $p.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
  $p.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
  $p.CloseFigure()
  return $p
}

function Draw-Icon([int]$s, [bool]$attention) {
  $bmp = New-Object System.Drawing.Bitmap($s, $s, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)

  # 底板：小尺寸留 0 边距，大尺寸留一点呼吸
  $m = if ($s -le 24) { 0 } else { [single]($s * 0.04) }
  $side = $s - 2 * $m
  $tilePath = New-RoundRect $m $m $side $side ([single]($side * 0.24))
  $g.FillPath((New-Object System.Drawing.SolidBrush($tile)), $tilePath)
  if ($s -ge 32) {
    $pen = New-Object System.Drawing.Pen($rim, [single][Math]::Max(1, $s / 64))
    $g.DrawPath($pen, $tilePath)
  }

  # 三根竖条：底边对齐，宽度和间距按整数像素取，小尺寸也不糊
  $bw = [Math]::Max(2, [int][Math]::Round($side * 0.17))
  $gap = [Math]::Max(1, [int][Math]::Round($side * 0.08))
  $total = 3 * $bw + 2 * $gap
  $x0 = [int][Math]::Round($m + ($side - $total) / 2)
  $bottom = [int][Math]::Round($m + $side * 0.80)
  for ($i = 0; $i -lt 3; $i++) {
    $h = [int][Math]::Max(3, [Math]::Round($side * $bars[$i].height))
    $x = $x0 + $i * ($bw + $gap)
    $brush = New-Object System.Drawing.SolidBrush($bars[$i].color)
    if ($s -le 20) {
      $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::None
      $g.FillRectangle($brush, $x, $bottom - $h, $bw, $h)
      $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    } else {
      $g.FillPath($brush, (New-RoundRect $x ($bottom - $h) $bw $h ([single]($bw / 2))))
    }
  }

  if ($attention) {
    $r = [single]($s * 0.19)
    $cx = [single]($s - $r - [Math]::Max(0, $s * 0.01))
    $cy = [single]($r + [Math]::Max(0, $s * 0.01))
    $ring = [single][Math]::Max(1, $s / 16)
    $g.FillEllipse((New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)), $cx - $r - $ring, $cy - $r - $ring, 2 * ($r + $ring), 2 * ($r + $ring))
    $g.FillEllipse((New-Object System.Drawing.SolidBrush($badge)), $cx - $r, $cy - $r, 2 * $r, 2 * $r)
  }
  $g.Dispose()
  return $bmp
}

function Write-Ico([string]$path, [bool]$attention) {
  $sizes = 16, 20, 24, 32, 40, 48, 64, 256
  $pngs = foreach ($s in $sizes) {
    $bmp = Draw-Icon $s $attention
    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    , $ms.ToArray()
  }
  $fs = [System.IO.File]::Create($path)
  $w = New-Object System.IO.BinaryWriter($fs)
  $w.Write([uint16]0); $w.Write([uint16]1); $w.Write([uint16]$sizes.Count)
  $offset = 6 + 16 * $sizes.Count
  for ($i = 0; $i -lt $sizes.Count; $i++) {
    $s = $sizes[$i]
    $b = if ($s -ge 256) { 0 } else { $s }
    $w.Write([byte]$b); $w.Write([byte]$b); $w.Write([byte]0); $w.Write([byte]0)
    $w.Write([uint16]1); $w.Write([uint16]32)
    $w.Write([uint32]$pngs[$i].Length); $w.Write([uint32]$offset)
    $offset += $pngs[$i].Length
  }
  foreach ($p in $pngs) { $w.Write($p) }
  $w.Dispose()
}

New-Item -ItemType Directory -Force $OutDir | Out-Null
Write-Ico (Join-Path $OutDir 'Chorus.ico') $false
Write-Ico (Join-Path $OutDir 'ChorusAttention.ico') $true
# 通知和「关于」页用的大图
$big = Draw-Icon 256 $false
$big.Save((Join-Path $OutDir 'Chorus.png'), [System.Drawing.Imaging.ImageFormat]::Png)
$big.Dispose()
Get-ChildItem $OutDir | Select-Object Name, Length
