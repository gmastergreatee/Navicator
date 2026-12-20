param(
  [string]$Action = "where",   # where | elem | atname | click | keys | wheel | shot
  [string]$Proc = "navicator", # process to drive: navicator, or navicat (reference app)
  [string]$Name = "",          # UIA name substring to locate (atname/click)
  [string]$At = "",            # window-relative "x,y" click point
  [string]$Screen = "",        # absolute screen "x,y" (elem target, or click point)
  [string]$Keys = "",          # SendKeys string after clicking
  [string]$Out = "",           # screenshot path for shot/click
  [int]$WaitMs = 700,
  [int]$WheelSteps = 3,        # wheel action: negative scrolls down
  [int]$WinW = 0,              # resize action: new window width
  [int]$WinH = 0,              # resize action: new window height
  [switch]$Dump
)
$ErrorActionPreference = 'Continue'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing, UIAutomationClient, UIAutomationTypes, Microsoft.VisualBasic, PresentationCore
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public class W32f {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, int d, uint e);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  public struct RECT { public int L,T,R,B; }
  public struct POINT { public int X,Y; }
}
'@
# NOTE: internal name is $p, not $proc — PowerShell variables are case-insensitive,
# so a $proc local collides with the [string]$Proc parameter and gets coerced to a
# string (losing MainWindowHandle). Cost an hour of "null handle" debugging.
$p = Get-Process $Proc | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $p) { Write-Host "NO PROCESS"; exit 1 }
$hwnd = $p.MainWindowHandle
function Force-Front {
  $fg = [W32f]::GetForegroundWindow()
  $fgPid = [uint32]0
  $fgThread = [W32f]::GetWindowThreadProcessId($fg, [ref]$fgPid)
  $curThread = [W32f]::GetCurrentThreadId()
  [void][W32f]::AttachThreadInput($fgThread, $curThread, $true)
  [void][W32f]::SetForegroundWindow($hwnd)
  [void][W32f]::BringWindowToTop($hwnd)
  [void][W32f]::AttachThreadInput($fgThread, $curThread, $false)
}
Force-Front
Start-Sleep -Milliseconds 350
$r = New-Object W32f+RECT
[void][W32f]::GetWindowRect($hwnd, [ref]$r)

function Show-Cursor {
  $p = New-Object W32f+POINT
  [void][W32f]::GetCursorPos([ref]$p)
  Write-Host "CURSOR ($($p.X),$($p.Y))  WINRECT $($r.L),$($r.T)-$($r.R),$($r.B)"
}
function Show-ElemAt([int]$x, [int]$y) {
  $pt = New-Object System.Windows.Point ([double]$x), ([double]$y)
  $el = [System.Windows.Automation.AutomationElement]::FromPoint($pt)
  if ($null -eq $el) { Write-Host "ELEM AT ($x,$y): none"; return }
  $n = $el.Current.Name
  $ct = [string]$el.Current.ControlType.ProgrammaticName
  $ct = $ct.Substring($ct.LastIndexOf('.') + 1)
  $rc = $el.Current.BoundingRectangle
  Write-Host "ELEM AT ($x,$y): $ct [$n] ($([int]$rc.X),$([int]$rc.Y) $([int]$rc.Width)x$([int]$rc.Height)) off=$($el.Current.IsOffscreen)"
}
function Click-At([int]$x, [int]$y) {
  [void][W32f]::SetCursorPos($x, $y)
  Start-Sleep -Milliseconds 80
  [W32f]::mouse_event(2,0,0,0,0)
  Start-Sleep -Milliseconds 60
  [W32f]::mouse_event(4,0,0,0,0)
}
$script:matches = @()
function Find-Named([string]$want) {
  $script:matches = @()
  $ae = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
  function Walk($el, $d) {
    if ($d -gt 24 -or $script:matches.Count -ge 6) { return }
    $name = $el.Current.Name
    if ($name -and $name.Contains($want)) {
      $rc = $el.Current.BoundingRectangle
      $ct = [string]$el.Current.ControlType.ProgrammaticName
      $ct = $ct.Substring($ct.LastIndexOf('.') + 1)
      $on = -not $el.Current.IsOffscreen
      $inWin = ($rc.X -ge $r.L -and $rc.Y -ge $r.T -and $rc.X -le ($r.R + 4) -and $rc.Y -le ($r.B + 4))
      if ($on -and $inWin -and $rc.Width -gt 2 -and $rc.Height -gt 2) {
        $script:matches += [pscustomobject]@{ Rect = $rc; Type = $ct }
      }
    }
    foreach ($c in $el.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)) { Walk $c ($d + 1) }
  }
  Walk $ae 0
  foreach ($m in $script:matches) {
    Write-Host ("MATCH {0} [$($m.Type)] ({1},{2} {3}x{4})" -f $Name, [int]$m.Rect.X, [int]$m.Rect.Y, [int]$m.Rect.Width, [int]$m.Rect.Height)
  }
  $btn = $script:matches | Where-Object { $_.Type -eq "Button" } | Select-Object -First 1
  if ($null -ne $btn) { return $btn.Rect }
  if ($script:matches.Count -gt 0) { return $script:matches[0].Rect }
  return $null
}

switch ($Action) {
  "where" {
    Show-Cursor
    if ($Screen -ne "") { $xy = $Screen.Split(","); Show-ElemAt ([int]$xy[0]) ([int]$xy[1]) }
  }
  "elem" {
    $xy = $Screen.Split(",")
    Show-ElemAt ([int]$xy[0]) ([int]$xy[1])
  }
  "atname" {
    $rect = Find-Named $Name
    if ($null -eq $rect) { Write-Host "NOT FOUND: $Name"; exit 2 }
    Show-ElemAt ([int]($rect.X + $rect.Width / 2)) ([int]($rect.Y + $rect.Height / 2))
  }
  "click" {
    if ($Name -ne "") {
      $rect = Find-Named $Name
      if ($null -eq $rect) { Write-Host "NOT FOUND: $Name"; exit 2 }
      $cx = [int]($rect.X + $rect.Width / 2); $cy = [int]($rect.Y + $rect.Height / 2)
    } elseif ($Screen -ne "") {
      $xy = $Screen.Split(","); $cx = [int]$xy[0]; $cy = [int]$xy[1]
    } else {
      $xy = $At.Split(","); $cx = $r.L + [int]$xy[0]; $cy = $r.T + [int]$xy[1]
    }
    Show-Cursor
    Write-Host "PRE  ELEM ($cx,$cy):"
    Show-ElemAt $cx $cy
    Click-At $cx $cy
    Start-Sleep -Milliseconds $WaitMs
    Write-Host "POST ELEM ($cx,$cy):"
    Show-ElemAt $cx $cy
    if ($Keys -ne "") {
      [System.Windows.Forms.SendKeys]::SendWait($Keys)
      Write-Host "SENT KEYS: $Keys"
      Start-Sleep -Milliseconds 400
    }
    if ($Out -ne "") {
      $r = New-Object W32f+RECT
      [void][W32f]::GetWindowRect($hwnd, [ref]$r)
      $w = $r.R - $r.L; $ht = $r.B - $r.T
      $bmp = New-Object System.Drawing.Bitmap $w, $ht
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.CopyFromScreen($r.L, $r.T, 0, 0, (New-Object System.Drawing.Size $w, $ht))
      $bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
      $g.Dispose(); $bmp.Dispose()
      Write-Host "SAVED: $Out (${w}x${ht} at $($r.L),$($r.T))"
    }
    if ($Dump) {
      $ae = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
      $script:n = 0; $script:v = 0
      function Dump($el, $d) {
        $script:v++
        if ($d -gt 9 -or $script:n -gt 150 -or $script:v -gt 6000) { return }
        $name = $el.Current.Name
        if ($name) {
          $script:n++
          $ct = [string]$el.Current.ControlType.ProgrammaticName
          $ct = $ct.Substring($ct.LastIndexOf('.') + 1)
          $rect = $el.Current.BoundingRectangle
          Write-Host ((((" " * ($d * 2))) + "$ct [$name] ($([int]$rect.X),$([int]$rect.Y) $([int]$rect.Width)x$([int]$rect.Height))"))
        }
        foreach ($c in $el.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)) { Dump $c ($d + 1) }
      }
      Dump $ae 0
      Write-Host "DUMP DONE nodes=$script:v named=$script:n"
    }
  }
  "dclick" {
    if ($Screen -ne "") { $xy = $Screen.Split(","); $cx = [int]$xy[0]; $cy = [int]$xy[1] }
    else { $xy = $At.Split(","); $cx = $r.L + [int]$xy[0]; $cy = $r.T + [int]$xy[1] }
    Show-Cursor
    [void][W32f]::SetCursorPos($cx, $cy)
    Start-Sleep -Milliseconds 60
    [W32f]::mouse_event(2,0,0,0,0); [W32f]::mouse_event(4,0,0,0,0)
    Start-Sleep -Milliseconds 70
    [W32f]::mouse_event(2,0,0,0,0); [W32f]::mouse_event(4,0,0,0,0)
    Start-Sleep -Milliseconds $WaitMs
    if ($Out -ne "") {
      $r = New-Object W32f+RECT
      [void][W32f]::GetWindowRect($hwnd, [ref]$r)
      $w = $r.R - $r.L; $ht = $r.B - $r.T
      $bmp = New-Object System.Drawing.Bitmap $w, $ht
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.CopyFromScreen($r.L, $r.T, 0, 0, (New-Object System.Drawing.Size $w, $ht))
      $bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
      $g.Dispose(); $bmp.Dispose()
      Write-Host "SAVED: $Out (${w}x${ht} at $($r.L),$($r.T))"
    }
  }
  "keys" {
    [System.Windows.Forms.SendKeys]::SendWait($Keys)
    Start-Sleep -Milliseconds $WaitMs
    Show-Cursor
    if ($Out -ne "") {
      $r = New-Object W32f+RECT
      [void][W32f]::GetWindowRect($hwnd, [ref]$r)
      $w = $r.R - $r.L; $ht = $r.B - $r.T
      $bmp = New-Object System.Drawing.Bitmap $w, $ht
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.CopyFromScreen($r.L, $r.T, 0, 0, (New-Object System.Drawing.Size $w, $ht))
      $bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
      $g.Dispose(); $bmp.Dispose()
      Write-Host "SAVED: $Out (${w}x${ht} at $($r.L),$($r.T))"
    }
  }
  "resize" {
    [void][W32f]::SetWindowPos($hwnd, [IntPtr]::Zero, $r.L, $r.T, $WinW, $WinH, 0x0004)
    Start-Sleep -Milliseconds 600
    $r = New-Object W32f+RECT
    [void][W32f]::GetWindowRect($hwnd, [ref]$r)
    Write-Host "RESIZED WINRECT $($r.L),$($r.T)-$($r.R),$($r.B)"
  }
  "wheel" {
    if ($Screen -ne "") { $xy = $Screen.Split(","); $cx = [int]$xy[0]; $cy = [int]$xy[1] }
    else { $xy = $At.Split(","); $cx = $r.L + [int]$xy[0]; $cy = $r.T + [int]$xy[1] }
    Show-Cursor
    [void][W32f]::SetCursorPos($cx, $cy)
    Start-Sleep -Milliseconds 80
    [W32f]::mouse_event(0x0800, 0, 0, (120 * $WheelSteps), 0)
    Start-Sleep -Milliseconds $WaitMs
    Write-Host "WHEELED ($cx,$cy) steps=$WheelSteps"
    if ($Out -ne "") {
      $r = New-Object W32f+RECT
      [void][W32f]::GetWindowRect($hwnd, [ref]$r)
      $w = $r.R - $r.L; $ht = $r.B - $r.T
      $bmp = New-Object System.Drawing.Bitmap $w, $ht
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.CopyFromScreen($r.L, $r.T, 0, 0, (New-Object System.Drawing.Size $w, $ht))
      $bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
      $g.Dispose(); $bmp.Dispose()
      Write-Host "SAVED: $Out (${w}x${ht} at $($r.L),$($r.T))"
    }
  }
  "shot" {
    Show-Cursor
    $r = New-Object W32f+RECT
    [void][W32f]::GetWindowRect($hwnd, [ref]$r)
    $w = $r.R - $r.L; $ht = $r.B - $r.T
    $bmp = New-Object System.Drawing.Bitmap $w, $ht
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($r.L, $r.T, 0, 0, (New-Object System.Drawing.Size $w, $ht))
    $bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose(); $bmp.Dispose()
    Write-Host "SAVED: $Out (${w}x${ht} at $($r.L),$($r.T))"
    if ($Dump) {
      $ae = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
      $script:n = 0; $script:v = 0
      function Dump($el, $d) {
        $script:v++
        if ($d -gt 9 -or $script:n -gt 150 -or $script:v -gt 6000) { return }
        $name = $el.Current.Name
        if ($name) {
          $script:n++
          $ct = [string]$el.Current.ControlType.ProgrammaticName
          $ct = $ct.Substring($ct.LastIndexOf('.') + 1)
          $rect = $el.Current.BoundingRectangle
          Write-Host ((((" " * ($d * 2))) + "$ct [$name] ($([int]$rect.X),$([int]$rect.Y) $([int]$rect.Width)x$([int]$rect.Height))"))
        }
        foreach ($c in $el.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)) { Dump $c ($d + 1) }
      }
      Dump $ae 0
      Write-Host "DUMP DONE nodes=$script:v named=$script:n"
    }
  }
}