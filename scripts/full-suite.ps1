$env:NAVIGATOR_LIVE_HOST = "DESKTOP-BDK882B"
$env:NAVIGATOR_LIVE_INSTANCE = "SQLEXPRESS"
$env:NAVIGATOR_LIVE_DB = "TestDb"
for ($i = 1; $i -le 3; $i++) {
  $out = & cargo test --manifest-path src-tauri/Cargo.toml 2>&1 | Out-String
  $line = ([regex]::Matches($out, "test result: [^\r\n]+") | ForEach-Object { $_.Value }) -join " | "
  Write-Output ("run {0}: {1}" -f $i, $line)
}