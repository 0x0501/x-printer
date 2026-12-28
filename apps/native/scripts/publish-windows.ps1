$ErrorActionPreference = "Stop"
foreach ($name in "R2_ACCOUNT_ID", "R2_BUCKET", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "X_PRINTER_UPDATE_URL") {
    if (![Environment]::GetEnvironmentVariable($name)) { throw "Missing $name" }
}
if ($env:R2_ACCOUNT_ID -notmatch '^[0-9a-f]{32}$') { throw "Invalid R2 account ID" }
$endpoint = "https://$env:R2_ACCOUNT_ID.r2.cloudflarestorage.com"
$env:AWS_DEFAULT_REGION = "auto"
$env:AWS_REQUEST_CHECKSUM_CALCULATION = "when_required"
$env:AWS_RESPONSE_CHECKSUM_VALIDATION = "when_required"
$common = @("--endpoint-url", $endpoint, "--bucket", $env:R2_BUCKET, "--no-cli-pager", "--output", "json")
$feed = "windows/update-windows-amd64.json"
$file = "dist/update-windows-amd64.json"
$manifest = Get-Content -Raw -LiteralPath $file | ConvertFrom-Json
$version = $manifest.version
$prefix = "windows/v$version"
$origin = ([uri]$env:X_PRINTER_UPDATE_URL).GetLeftPart([System.UriPartial]::Authority)
$part = '(?:0|[1-9][0-9]{0,4})'
$stable = "$part\.$part\.$part"
function Test-WindowsVersion([string]$value) {
    if ($value -cnotmatch "\A$stable\z") { return $false }
    $number = [version]$value
    return $number.Major -le 65535 -and $number.Minor -le 65535 -and $number.Build -le 65535
}

if (!(Test-WindowsVersion $version) -or !$manifest.server -or $origin -cnotlike 'https://*' -or
    $env:GITHUB_REF_NAME -cne "win-v$version" -or $manifest.url -cne "$origin/$prefix/x-printer.tar.gz" -or
    $manifest.installer -cne "$origin/$prefix/x-printer.exe" -or !$manifest.signature2 -or !$manifest.manifestSignature) {
    throw "The signed manifest does not match this release"
}

function Confirm-PublicFile([string]$url, [string]$path) {
    $check = [IO.Path]::GetTempFileName()
    try {
        Invoke-WebRequest -Uri $url -OutFile $check -MaximumRedirection 0 -TimeoutSec 180 -UseBasicParsing
        if ((Get-FileHash -LiteralPath $check).Hash -ne (Get-FileHash -LiteralPath $path).Hash) {
            throw "The public download differs from $path. Check the release and CDN cache."
        }
    } finally {
        Remove-Item -LiteralPath $check
    }
}

function Publish-WindowsPackage([string]$name, [string]$url, [string]$type) {
    $path = "dist/$name"
    $key = "$prefix/$name"
    if ($key -cnotin $keys) {
        aws s3api put-object @common --key $key --body $path --content-type $type --if-none-match '*' `
            --cache-control "public, max-age=0, s-maxage=300, must-revalidate"
        if ($LASTEXITCODE) { throw "Failed to publish $key" }
    }
    Confirm-PublicFile $url $path
}

function Remove-OlderWindowsPackages {
    foreach ($key in $keys) {
        if ($key -cnotmatch "\Awindows/v($stable)/x-printer\.(?:exe|tar\.gz)\z") { continue }
        $old = $Matches[1]
        if (!(Test-WindowsVersion $old) -or [version]$old -ge [version]$version) { continue }
        aws s3api delete-object @common --key $key
        if ($LASTEXITCODE) { throw "v$version is live. Rerun this release to finish removing $key." }
        Write-Host "Removed $key"
    }
}

# Let the CLI collect every page. Only delete keys from this pre-publication snapshot.
$result = aws s3api list-objects-v2 @common --prefix "windows/"
if ($LASTEXITCODE) { throw "Failed to list the Windows release objects" }
$keys = ($result | ConvertFrom-Json).Contents.Key
$condition = @("--if-none-match", "*")
if ($feed -cin $keys) {
    $previous = [IO.Path]::GetTempFileName()
    try {
        $result = aws s3api get-object @common --key $feed $previous
        if ($LASTEXITCODE) { throw "Failed to read $feed" }
        $current = Get-Content -LiteralPath $previous -Raw | ConvertFrom-Json
        if ($current.server -cne $manifest.server) { throw "The feed belongs to another server" }
        if (!(Test-WindowsVersion $current.version)) { throw "Invalid version in $feed" }
        if ([version]$current.version -gt [version]$version) {
            Write-Host "Feed is already at v$($current.version)"
            return
        }
        if ($current.version -ceq $version) {
            # A retry after a cleanup failure must never overwrite a live version.
            if ($current.url -cne $manifest.url -or $current.installer -cne $manifest.installer -or
                $current.signature2 -cne $manifest.signature2 -or $current.installerSha256 -cne $manifest.installerSha256) {
                throw "v$version is already published with different files. Use a higher version."
            }
            Confirm-PublicFile "$origin/$feed" $previous
            Confirm-PublicFile $current.installer "dist/x-printer.exe"
            Confirm-PublicFile $current.url "dist/x-printer.tar.gz"
            Remove-OlderWindowsPackages
            return
        }
        $etag = ($result | ConvertFrom-Json).ETag
        if (!$etag) { throw "No ETag returned for $feed" }
        $condition = @("--if-match", $etag)
    } finally {
        Remove-Item -LiteralPath $previous
    }
}
Publish-WindowsPackage "x-printer.exe" $manifest.installer "application/octet-stream"
Publish-WindowsPackage "x-printer.tar.gz" $manifest.url "application/gzip"

# A failed compare-and-swap or a stale public feed must leave the old downloads intact.
aws s3api put-object @common --key $feed --body $file --content-type "application/json" `
    --cache-control "no-store, max-age=0" @condition
if ($LASTEXITCODE) { throw "The Windows feed changed or upload failed. Check the current version before retrying." }
Confirm-PublicFile "$origin/$feed" $file
Write-Host "Installer SHA-256: $($manifest.installerSha256)"
Remove-OlderWindowsPackages
