$cred = "protocol=https`nhost=github.com`n" | git credential fill | Out-String
$tok = ($cred -split "`n" | Where-Object { $_ -match "^password=" }) -replace "^password=", ""
$tok = $tok.Trim()
$h = @{ Authorization = "Bearer $tok"; Accept = "application/vnd.github+json"; "User-Agent" = "navicator-script" }
$sha = $args[0]
$r = Invoke-RestMethod -Uri "https://api.github.com/repos/gmastergreatee/Navicator/commits/$sha/check-runs" -Headers $h
Write-Output ("total={0}" -f $r.total_count)
foreach ($c in $r.check_runs) { Write-Output ("{0} | {1} | {2} | {3}" -f $c.name, $c.status, $c.conclusion, $c.html_url) }