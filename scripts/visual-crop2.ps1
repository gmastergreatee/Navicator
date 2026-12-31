param([string]$Src = "docs\screenshots\visual-clean.png")
Add-Type -AssemblyName System.Drawing
$img = [System.Drawing.Image]::FromFile((Resolve-Path $Src))
$out = "docs\screenshots\audit"
$regions = @(
  @{n="editor-top";    x=330;  y=140; w=1170; h=260; z=1},
  @{n="editor-body";   x=330;  y=400; w=1170; h=240; z=1},
  @{n="statusbar";     x=0;    y=925; w=1500; h=32;  z=2},
  @{n="conn-cards";    x=0;    y=330; w=330;  h=330; z=2},
  @{n="messages";      x=330;  y=700; w=700;  h=230; z=2},
  @{n="tabstrip";      x=330;  y=120; w=1170; h=60;  z=2}
)
foreach ($r in $regions) {
  $w = $r.w * $r.z; $h = $r.h * $r.z
  $bmp = New-Object System.Drawing.Bitmap $w, $h
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::NearestNeighbor
  $g.DrawImage($img, (New-Object System.Drawing.Rectangle(0,0,$w,$h)), (New-Object System.Drawing.Rectangle($r.x,$r.y,$r.w,$r.h)), [System.Drawing.GraphicsUnit]::Pixel)
  $g.Dispose()
  $bmp.Save((Join-Path $out "$($r.n).png"), [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  Write-Host "saved $($r.n).png (${w}x${h})"
}
$img.Dispose()