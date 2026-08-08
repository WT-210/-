[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$HtmlPath,
  [Parameter(Mandatory = $true)][string]$PdfPath,
  [Parameter(Mandatory = $true)][string]$OutPath
)

$ErrorActionPreference = 'Stop'
$word = $null
$doc = $null

function Write-Result {
  param([hashtable]$Data)
  $json = $Data | ConvertTo-Json -Depth 4 -Compress
  [IO.File]::WriteAllText($OutPath, $json, (New-Object System.Text.UTF8Encoding $false))
}

try {
  $word = New-Object -ComObject Word.Application
  $word.Visible = $false
  $word.DisplayAlerts = 0
  $doc = $word.Documents.Open((Resolve-Path -LiteralPath $HtmlPath).ProviderPath, $false, $true)
  $doc.ExportAsFixedFormat($PdfPath, 17)
  Write-Result @{ exported = $true }
}
catch {
  $code = if ($null -eq $word -and $_.Exception.Message -match 'ActiveX|COM') { 'WORD_NOT_INSTALLED' } else { 'WORD_EXPORT_FAILED' }
  Write-Result @{ exported = $false; code = $code; error = $_.Exception.Message }
  exit 3
}
finally {
  if ($null -ne $doc) { try { $doc.Close(0) } catch { } }
  if ($null -ne $word) { try { $word.Quit() } catch { } }
}
