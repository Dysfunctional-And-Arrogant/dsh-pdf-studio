// Local Microsoft Office layout-preserving conversion for DOCX / PPTX.
// Office is only a converter on this Windows machine; the bytes and the output
// never leave the computer. The browser's pure-JS text extraction remains the
// fallback when Office is unavailable.
import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const MAX_OFFICE_INPUT_BYTES = 200 * 1024 * 1024;
const CONVERT_TIMEOUT_MS = 180000;

// Keep this script ASCII-only: Windows PowerShell 5.1's -File reader assumes
// the ANSI code page unless a BOM is present.
const POWERPOINT_AND_WORD_SCRIPT = `param(
  [Parameter(Mandatory=$true)][ValidateSet('docx','doc','pptx','ppt')][string]$Kind,
  [Parameter(Mandatory=$true)][string]$InputFile,
  [Parameter(Mandatory=$true)][string]$OutputFile
)
$ErrorActionPreference = 'Stop'
if ($Kind -eq 'docx' -or $Kind -eq 'doc') {
  $app = New-Object -ComObject Word.Application
  try {
    $app.Visible = $false
    $app.DisplayAlerts = 0
    $app.AutomationSecurity = 3
    $doc = $app.Documents.Open($InputFile, $false, $true)
    try { $doc.ExportAsFixedFormat($OutputFile, 17) }
    finally { $doc.Close(0) }
  }
  finally { $app.Quit() }
} else {
  $app = New-Object -ComObject PowerPoint.Application
  try {
    $app.DisplayAlerts = 1
    $pres = $app.Presentations.Open($InputFile, $true, $true, $false)
    try { $pres.SaveAs($OutputFile, 32) }
    finally { $pres.Close() }
  }
  finally { $app.Quit() }
}
if (-not (Test-Path -LiteralPath $OutputFile)) { throw 'Office did not create a PDF output.' }
`;

export class OfficeConversionError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'OfficeConversionError';
    this.code = options.code || 'OFFICE_CONVERSION_FAILED';
    this.status = options.status || 422;
  }
}

function officeFailure(error) {
  if (error instanceof OfficeConversionError) return error;
  const stderr = String(error?.stderr || '').trim();
  const raw = stderr || String(error?.message || error || '');
  if (error?.code === 'ENOENT') {
    return new OfficeConversionError('未找到 Microsoft Office 或 Windows PowerShell，无法按原版式转换。', {
      status: 501,
      code: 'OFFICE_UNAVAILABLE',
    });
  }
  if (error?.killed || error?.code === 'ETIMEDOUT' || /timed out/i.test(raw)) {
    return new OfficeConversionError('Microsoft Office 转换超时。请确认文档没有弹窗或损坏，然后重试。', {
      status: 504,
      code: 'OFFICE_TIMEOUT',
    });
  }
  const detail = raw.split(/\r?\n/).filter(Boolean).slice(-2).join(' ').slice(0, 400);
  return new OfficeConversionError(
    `Microsoft Office 未能按原版式转换这个文件${detail ? `：${detail}` : '。'}`,
    { status: 422, code: 'OFFICE_CONVERSION_FAILED' },
  );
}

/**
 * Convert a DOC/DOCX/PPT/PPTX byte buffer with the locally installed Microsoft Office.
 * @param {'docx'|'doc'|'pptx'|'ppt'} kind
 * @param {Uint8Array|Buffer} bytes
 * @returns {Promise<Buffer>} PDF bytes
 */
export async function convertOfficeToPdf(kind, bytes) {
  const normalizedKind = String(kind || '').toLowerCase();
  if (!['docx', 'doc', 'pptx', 'ppt'].includes(normalizedKind)) {
    throw new OfficeConversionError('仅支持 .doc、.docx、.ppt 和 .pptx 的版面转换。', { status: 400, code: 'UNSUPPORTED_OFFICE_KIND' });
  }
  if (process.platform !== 'win32') {
    throw new OfficeConversionError('Microsoft Office 版式转换目前只支持 Windows。', {
      status: 501,
      code: 'OFFICE_UNAVAILABLE',
    });
  }
  if (!bytes || !bytes.byteLength) {
    throw new OfficeConversionError('这个 Office 文件是空的。', { status: 400, code: 'EMPTY_OFFICE_FILE' });
  }
  if (bytes.byteLength > MAX_OFFICE_INPUT_BYTES) {
    throw new OfficeConversionError('这个 Office 文件超过 200 MB，无法进行版式转换。', {
      status: 413,
      code: 'OFFICE_FILE_TOO_LARGE',
    });
  }

  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-pdf-office-'));
  try {
    const inputFile = path.join(workDir, `input.${normalizedKind}`);
    const outputFile = path.join(workDir, 'output.pdf');
    const scriptFile = path.join(workDir, 'convert.ps1');
    await fsp.writeFile(inputFile, bytes);
    await fsp.writeFile(scriptFile, POWERPOINT_AND_WORD_SCRIPT, 'ascii');
    const powershell = path.join(
      process.env.SystemRoot || 'C:\\Windows',
      'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe',
    );
    await execFileAsync(powershell, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', scriptFile, '-Kind', normalizedKind, '-InputFile', inputFile, '-OutputFile', outputFile,
    ], {
      timeout: CONVERT_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      encoding: 'utf8',
    });
    const pdf = await fsp.readFile(outputFile);
    if (pdf.length < 5 || pdf.subarray(0, 5).toString('latin1') !== '%PDF-') {
      throw new OfficeConversionError('Microsoft Office 没有生成有效的 PDF 输出。', { status: 422 });
    }
    return pdf;
  } catch (error) {
    throw officeFailure(error);
  } finally {
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
