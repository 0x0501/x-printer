$ErrorActionPreference = "Stop"
Push-Location (Join-Path $PSScriptRoot "../..")
try {
    foreach ($name in "ManualDuplex", "SheetPlan") {
        $meta = Join-Path ([IO.Path]::GetTempPath()) ("xprinter-tlc-" + [guid]::NewGuid())
        & tlc.cmd -workers 1 -metadir $meta -config "$PSScriptRoot\$name.cfg" "$PSScriptRoot\$name.tla"
        if ($LASTEXITCODE -ne 0) { throw "$name model failed" }
    }
    Set-Location apps/api
    & bun test tests/duplex.test.ts
    if ($LASTEXITCODE -ne 0) { throw "Duplex implementation checks failed" }
} finally {
    Pop-Location
}
