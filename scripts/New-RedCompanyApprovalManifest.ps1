[CmdletBinding()]
param(
    [ValidateRange(1, 5)]
    [int]$CompanyCount = 1,
    [string]$FixturePath = (Join-Path $PSScriptRoot '..\tmp\red-stage-fixture-input.local.json')
)

$fixture = $null
$keyPointer = [IntPtr]::Zero
$utf8 = New-Object System.Text.UTF8Encoding($false)
$approvals = @()
try {
    $fixture = Get-Content -Raw -Encoding UTF8 -LiteralPath $FixturePath -ErrorAction Stop |
        ConvertFrom-Json -ErrorAction Stop
    if ($fixture.approvalSecret -cnotmatch '^[0-9a-f]{64}$') {
        throw 'Invalid replacement approval secret.'
    }
    $guid = '^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$'
    if ($fixture.microsoft.tenantId -notmatch $guid -or $fixture.microsoft.objectId -notmatch $guid) {
        throw 'Invalid verified Microsoft identity.'
    }
    $generator = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'red-company-approval.mjs') -ErrorAction Stop).Path
    $node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    for ($i = 1; $i -le $CompanyCount; $i++) {
        $keyBytes = $null
        $secureKey = $null
        $child = $null
        $generatorInput = $null
        try {
            $name = Read-Host "Company $i name"
            $secureKey = Read-Host "Company $i API key" -AsSecureString
            $keyPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureKey)
            $generatorInput = @{
                approvalSecret = $fixture.approvalSecret
                tenantId = $fixture.microsoft.tenantId
                objectId = $fixture.microsoft.objectId
                companyName = $name
                apiKey = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($keyPointer)
            }
            $keyBytes = $utf8.GetBytes((ConvertTo-Json -InputObject $generatorInput -Compress))
            $generatorInput.Clear()
            $start = New-Object System.Diagnostics.ProcessStartInfo
            $start.FileName = $node
            $start.Arguments = '"' + $generator + '"'
            $start.UseShellExecute = $false
            $start.CreateNoWindow = $true
            $start.RedirectStandardInput = $true
            $start.RedirectStandardOutput = $true
            $start.RedirectStandardError = $true
            $start.StandardOutputEncoding = $utf8
            $child = [System.Diagnostics.Process]::Start($start)
            $errorRead = $child.StandardError.ReadToEndAsync()
            $child.StandardInput.BaseStream.Write($keyBytes, 0, $keyBytes.Length)
            $child.StandardInput.Close()
            $output = $child.StandardOutput.ReadToEnd()
            $child.WaitForExit()
            if ($child.ExitCode -ne 0) { throw 'Approval generator failed.' }
            $entry = ConvertFrom-Json -InputObject $output -ErrorAction Stop
            if ($approvals | Where-Object { $_.companyName -ieq $entry.companyName }) {
                throw 'Duplicate company name.'
            }
            $approvals += $entry
        } finally {
            if ($keyPointer -ne [IntPtr]::Zero) {
                [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($keyPointer)
                $keyPointer = [IntPtr]::Zero
            }
            if ($generatorInput) { $generatorInput.Clear() }
            if ($keyBytes) { [Array]::Clear($keyBytes, 0, $keyBytes.Length) }
            if ($secureKey) { $secureKey.Dispose() }
            if ($child) { $child.Dispose() }
        }
    }

    Set-Clipboard -Value (ConvertTo-Json -InputObject $approvals -Compress) -ErrorAction Stop
    Write-Host "Copied $($approvals.Count) Microsoft company approval(s) to the clipboard."
} catch {
    Write-Warning 'Approval generation failed. Check the private fixture input, Node installation, and distinct company names and keys. No manifest was copied.'
}
