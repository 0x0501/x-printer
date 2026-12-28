# Offline contract test. Both network commands are shadowed in this script scope.
$ErrorActionPreference = "Stop"
$publish = Join-Path $PSScriptRoot "publish-windows.ps1"
$root = Join-Path ([IO.Path]::GetTempPath()) ("x-printer-publish-" + [guid]::NewGuid())
$bucket = [Collections.Generic.Dictionary[string,string]]::new([StringComparer]::Ordinal)
$feedKey = "windows/update-windows-amd64.json"
$log = [Collections.Generic.List[string]]::new()
$fault = ""
$saved = @{}
foreach ($name in "R2_ACCOUNT_ID", "R2_BUCKET", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "X_PRINTER_UPDATE_URL",
    "GITHUB_REF_NAME", "AWS_DEFAULT_REGION", "AWS_REQUEST_CHECKSUM_CALCULATION", "AWS_RESPONSE_CHECKSUM_VALIDATION") {
    $saved[$name] = [Environment]::GetEnvironmentVariable($name)
}

function aws {
    $global:LASTEXITCODE = 0
    $operation = $args[1]
    $key = $args[[array]::IndexOf($args, "--key") + 1]
    switch ($operation) {
        "list-objects-v2" {
            if ("--no-paginate" -in $args -or "--max-items" -in $args) { throw "Truncated object listing" }
            $items = @(foreach ($item in $bucket.Keys) { @{ Key = $item } })
            return (@{ Contents = $items } | ConvertTo-Json -Depth 4)
        }
        "get-object" {
            Set-Content -LiteralPath $args[-1] -Value $bucket[$key] -NoNewline -Encoding ascii
            return '{"ETag":"mock-etag"}'
        }
        "put-object" {
            $log.Add("put $key")
            if ($bucket.ContainsKey($key)) {
                if ($key -cne $feedKey -or "--if-match" -notin $args -or "mock-etag" -notin $args) {
                    throw "Unexpected overwrite of $key"
                }
            } elseif ("--if-none-match" -notin $args -or "*" -notin $args) {
                throw "Unconditional upload of $key"
            }
            if ($fault -eq "conflict" -and $key -ceq $feedKey) { $global:LASTEXITCODE = 1; return }
            $path = $args[[array]::IndexOf($args, "--body") + 1]
            $bucket[$key] = Get-Content -LiteralPath $path -Raw
        }
        "delete-object" {
            $log.Add("delete $key")
            if ($fault -eq "cleanup") { $global:LASTEXITCODE = 1; return }
            [void]$bucket.Remove($key)
        }
        default { throw "Unexpected AWS request: $operation" }
    }
}

function Invoke-WebRequest($Uri, $OutFile, $MaximumRedirection, $TimeoutSec, [switch]$UseBasicParsing) {
    $key = ([uri]$Uri).AbsolutePath.TrimStart("/")
    $log.Add("read $key")
    $body = $bucket[$key]
    if ($fault -ceq $key) { $body = "stale" }
    Set-Content -LiteralPath $OutFile -Value $body -NoNewline -Encoding ascii
}

function New-TestRelease([string]$number) {
    $env:GITHUB_REF_NAME = "win-v$number"
    $base = "$env:X_PRINTER_UPDATE_URL/windows/v$number"
    Set-Content dist/x-printer.exe -Value "installer $number" -NoNewline -Encoding ascii
    Set-Content dist/x-printer.tar.gz -Value "archive $number" -NoNewline -Encoding ascii
    @{
        version = $number
        server = "https://print.example.test/"
        url = "$base/x-printer.tar.gz"
        installer = "$base/x-printer.exe"
        installerSha256 = (Get-FileHash dist/x-printer.exe).Hash
        signature2 = "archive-signature"
        manifestSignature = "manifest-signature"
    } | ConvertTo-Json | Set-Content dist/update-windows-amd64.json -Encoding ascii
    $log.Clear()
}

function Test-PublishFailure($scenario, $message) {
    $fault = $scenario
    $log.Clear()
    try { & $publish } catch {
        if ($_.Exception.Message -notlike $message) { throw }
        return
    }
    throw "Unexpected success for $scenario"
}

[void](New-Item -ItemType Directory -Path (Join-Path $root "dist"))
Push-Location -LiteralPath $root
try {
    $env:R2_ACCOUNT_ID = "a" * 32
    $env:R2_BUCKET = "test"
    $env:AWS_ACCESS_KEY_ID = "test"
    $env:AWS_SECRET_ACCESS_KEY = "test"
    $env:X_PRINTER_UPDATE_URL = "https://updates.example.test"
    New-TestRelease "1.2.9"
    & $publish
    if ($bucket.Count -ne 3) { throw "First release incomplete" }
    $before = $bucket[$feedKey]
    $old = "windows/v1.2.9/x-printer.exe"
    $stale = "windows/v0.7.1/x-printer.tar.gz"
    $bucket[$stale] = "orphan"
    $keep = @("windows/v1.2.9/notes", "windows/v1.2.9/X-printer.exe", "windows/v1.02.3/x-printer.exe",
        "windows/v1.99999.0/x-printer.exe", "windows/v1.2.11/x-printer.tar.gz", "other/v1.0.0/x-printer.exe")
    foreach ($key in $keep) { $bucket[$key] = "unrelated" }

    New-TestRelease "1.2.10"
    Test-PublishFailure "windows/v1.2.10/x-printer.tar.gz" "*public download differs*"
    Test-PublishFailure "conflict" "*feed changed*"
    if ($bucket[$feedKey] -cne $before -or !$bucket.ContainsKey($old)) { throw "Failed publish replaced the live version" }
    Test-PublishFailure $feedKey "*public download differs*"
    if (!$bucket.ContainsKey($old)) { throw "Deleted before public manifest verification" }
    Test-PublishFailure "cleanup" "*finish removing*"
    $log.Clear()
    & $publish
    if ($log -like "put *" -or $bucket.Count -ne $keep.Count + 3 -or $bucket.ContainsKey($old) -or $bucket.ContainsKey($stale)) {
        throw "Cleanup retry failed"
    }
    foreach ($key in $keep) { if ($bucket[$key] -cne "unrelated") { throw "Touched $key" } }
    New-TestRelease "1.2.9"
    & $publish
    if ($log.Count) { throw "Older tag republished" }
    New-TestRelease "1.10.0"
    & $publish
    if ($log.IndexOf("read $feedKey") -lt 0 -or $log.IndexOf("delete windows/v1.2.10/x-printer.exe") -le $log.IndexOf("read $feedKey")) {
        throw "Cleanup did not follow verification"
    }
    Write-Host "Latest-only publishing passed"
} finally {
    foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
    Pop-Location
    if ([IO.Path]::GetDirectoryName($root) -eq [IO.Path]::GetTempPath().TrimEnd('\') -and
        [IO.Path]::GetFileName($root) -match '^x-printer-publish-[0-9a-f-]{36}$') {
        Remove-Item -LiteralPath $root -Force -Recurse
    }
}
