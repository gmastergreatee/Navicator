Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n);' -Name WinFg -Namespace Native
$w = [Native.WinFg]::GetForegroundWindow()
$sb = New-Object System.Text.StringBuilder 256
[void][Native.WinFg]::GetWindowText($w, $sb, 256)
Write-Output $sb.ToString()