param([string]$Src = "docs\screenshots\visual-clean.png")
Add-Type -AssemblyName System.Drawing
$img = [System.Drawing.Image]::FromFile((Resolve-Path $Src))
Write-Host "size: $($img.Width)x$($img.Height)"
$out = "docs\screenshots\audit"
New-Item -ItemType Directory -Force -Path $out | Out-Null
# 3x3 grid tiles + targeted regions
$regions = @(
  @{n="topleft";     x=0;   y=0;   w=500; h=320},
  @{n="topmid";      x=500; y=0;   w=500; h=320},
  @{n="topright";    x=1000;y=0;   w=500; h=320},
  @{n="midleft";     x=0;   y=320; w=500; h=320},
  @{n="midmid";      x=500; y=320; w=500; h=320},
  @{n="midright";    x=1000;y=320; w=500; h=320},
  @{n="botleft";     x=0;   y=640; w=500; h=317},
  @{n="botmid";      x=500; y=640; w=500; h=317},
  @{n="botright";    x=1000;y=640; w=500; h=317}
)
foreach ($r in $regions) {
  $bmp = New-Object System.Drawing.Bitmap ($r.w), ($r.h)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.DrawImage($img, (New-Object System.Drawing.Rectangle(0,0,$r.w,$r.h)), (New-Object System.Drawing.Rectangle($r.x,$r.y,$r.w,$r.h)), [System.Drawing.GraphicsUnit]::Pixel)
  $g.Dispose()
  $bmp.Save((Join-Path $out "$($r.n).png"), [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  Write-Host "saved $($r.n).png"
}
$img.Dispose()