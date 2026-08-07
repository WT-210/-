<#
.SYNOPSIS
    以只读方式检查 docx 排版信息，或导出 PDF。

.DESCRIPTION
    docx 的页数是排版渲染产物，XML 里不存在，docProps/app.xml 也不可靠
    （实测常见生成器完全不产出该文件）。Word COM 是唯一可靠来源。

    结果一律写入 UTF-8 无 BOM 文件，不经 stdout 回传。实测 stdout 会损坏
    中文（「关键词：优化」变成「关键词：优�?」），且设置
    [Console]::OutputEncoding 无效 —— 损坏发生在管道层。stdout 只用于
    诊断与错误码。

.PARAMETER Path
    待检查的 docx 绝对路径。

.PARAMETER OutPath
    结果 JSON 的输出路径。

.PARAMETER Mode
    inspect = 读取排版信息；export = 导出 PDF；probe = 仅探测 Word 可用性。

.PARAMETER PdfPath
    Mode 为 export 时的 PDF 输出路径。
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $false)][string]$Path,
  [Parameter(Mandatory = $true)][string]$OutPath,
  [Parameter(Mandatory = $false)][ValidateSet('inspect', 'export', 'probe')][string]$Mode = 'inspect',
  [Parameter(Mandatory = $false)][string]$PdfPath
)

$ErrorActionPreference = 'Stop'

# Word COM 常量。用字面量而非 Microsoft.Office.Interop 枚举，
# 避免依赖 Interop 程序集是否注册。
$wdStatisticPages = 2
$wdStatisticWords = 0
$wdActiveEndPageNumber = 3
$wdExportFormatPDF = 17
$wdDoNotSaveChanges = 0

function Write-Result {
  param([hashtable]$Data)
  # 必须 UTF8Encoding($false)：带 BOM 会让 Node 的 JSON.parse 失败。
  $json = $Data | ConvertTo-Json -Depth 6 -Compress
  [IO.File]::WriteAllText($OutPath, $json, (New-Object System.Text.UTF8Encoding $false))
}

function New-WordApplication {
  $app = New-Object -ComObject Word.Application
  $app.Visible = $false
  # DisplayAlerts = 0 防止弹窗阻塞子进程，导致外层只能靠超时收场。
  $app.DisplayAlerts = 0
  return $app
}

if ($Mode -eq 'probe') {
  $app = $null
  try {
    $app = New-WordApplication
    Write-Result @{ available = $true; version = [string]$app.Version }
    Write-Output 'WORD_OK'
  }
  catch {
    Write-Result @{ available = $false; error = $_.Exception.Message }
    Write-Output 'WORD_NOT_INSTALLED'
  }
  finally {
    if ($null -ne $app) { try { $app.Quit() } catch { } }
  }
  exit 0
}

if ([string]::IsNullOrWhiteSpace($Path)) {
  Write-Result @{ error = 'MISSING_PATH' }
  Write-Output 'WORD_OPEN_FAILED'
  exit 3
}

if (-not (Test-Path -LiteralPath $Path)) {
  Write-Result @{ error = "文件不存在: $Path" }
  Write-Output 'WORD_OPEN_FAILED'
  exit 3
}

# 传给 COM 的必须是绝对路径：Word 的工作目录与 PowerShell 不同，
# 相对路径会打开错误的文件或直接失败。
$resolvedPath = (Resolve-Path -LiteralPath $Path).ProviderPath

$word = $null
$doc = $null

try {
  $word = New-WordApplication

  # Documents.Open(FileName, ConfirmConversions, ReadOnly)
  # ReadOnly = $true 是硬要求：一旦以可写方式打开，Word 可能改写文件，
  # 使已登记的 MD5 失效，而 MD5 须在 9/13 20:00 前上传且不可再变。
  $doc = $word.Documents.Open($resolvedPath, $false, $true)

  if ($Mode -eq 'export') {
    if ([string]::IsNullOrWhiteSpace($PdfPath)) {
      Write-Result @{ error = 'MISSING_PDF_PATH' }
      Write-Output 'WORD_EXPORT_FAILED'
      exit 4
    }

    $doc.ExportAsFixedFormat($PdfPath, $wdExportFormatPDF)
    Write-Result @{
      exported  = $true
      pdfPath   = $PdfPath
      pageCount = [int]$doc.ComputeStatistics($wdStatisticPages)
    }
    Write-Output 'EXPORT_OK'
    exit 0
  }

  $paragraphs = @()
  foreach ($paragraph in $doc.Paragraphs) {
    $text = $paragraph.Range.Text
    if ($null -ne $text) {
      # Word 段落文本以 \r 结尾，并可能含表格单元格分隔符 \a。
      $text = $text.TrimEnd([char]13, [char]7).Trim()
    }
    $paragraphs += @{
      text = [string]$text
      page = [int]$paragraph.Range.Information($wdActiveEndPageNumber)
    }
  }

  $setup = $doc.PageSetup
  Write-Result @{
    pageCount = [int]$doc.ComputeStatistics($wdStatisticPages)
    wordCount = [int]$doc.ComputeStatistics($wdStatisticWords)
    # TablesOfContents 为空集合时 .Count 可能报错，用 @() 包裹后取长度。
    hasToc    = (@($doc.TablesOfContents).Count -gt 0)
    marginsMm = @{
      # PageSetup 单位为 pt，1 英寸 = 72pt = 25.4mm。
      # 保留两位小数：Word 默认 25.4mm 恰在 25mm 阈值边缘，取整会吞掉差异。
      top    = [math]::Round($setup.TopMargin * 25.4 / 72, 2)
      right  = [math]::Round($setup.RightMargin * 25.4 / 72, 2)
      bottom = [math]::Round($setup.BottomMargin * 25.4 / 72, 2)
      left   = [math]::Round($setup.LeftMargin * 25.4 / 72, 2)
    }
    pageWidthMm  = [math]::Round($setup.PageWidth * 25.4 / 72, 2)
    pageHeightMm = [math]::Round($setup.PageHeight * 25.4 / 72, 2)
    paragraphs   = $paragraphs
  }
  Write-Output 'INSPECT_OK'
  exit 0
}
catch {
  Write-Result @{ error = $_.Exception.Message }
  Write-Output 'WORD_OPEN_FAILED'
  exit 3
}
finally {
  # 顺序要紧：先关文档再退出应用，否则 Word 可能因文档未关而拒绝退出，
  # 留下孤儿进程等外层超时清理。
  if ($null -ne $doc) {
    try { $doc.Close($wdDoNotSaveChanges) } catch { }
  }
  if ($null -ne $word) {
    try { $word.Quit() } catch { }
  }
}
