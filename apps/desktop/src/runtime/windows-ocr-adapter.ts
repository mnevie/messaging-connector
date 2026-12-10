import { execFile } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  DEFAULT_MAX_OCR_BYTES,
  DEFAULT_MAX_OCR_PDF_PAGES,
  DEFAULT_OCR_TIMEOUT_MS,
  isSupportedOcrMimeType,
  normalizeOcrMimeType,
  type OcrExtractInput,
  type OcrPageMetadata,
  type OcrPort,
  type OcrResult,
  type OcrResultMetadata,
} from "@mnevie/brain-intake";
import type { PlatformKind } from "@mnevie/connector-kit/platform";
import { normalizePlatformKind } from "./windows-dpapi-store.js";

const execFileAsync = promisify(execFile);

// @mnevie/brain-intake@0.1.1 defines OcrResult["engine"] as "stub" | "apple_vision";
// MNE-688 widens OcrResult["engine"] in 0.1.2 to include "windows_ocr".
// Using an explicit double-cast ensures zero type errors on 0.1.1 and zero breaks on 0.1.2.
export const WINDOWS_OCR_ENGINE = "windows_ocr" as unknown as OcrResult["engine"];

export const WINDOWS_OCR_POWERSHELL_SCRIPT = `
param(
  [Parameter(Mandatory = $true)][string]$InputPath,
  [string]$LanguageHints = "",
  [int]$MaxPdfPages = 10
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Runtime.WindowsRuntime

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and
  $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
})[0]

function Await-WinRtAsync {
  param($WinRtTask, [Type]$ResultType)
  $netTask = $asTaskGeneric.MakeGenericMethod($ResultType).Invoke($null, @($WinRtTask))
  $netTask.GetAwaiter().GetResult()
}

$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Storage.FileAccessMode, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapPixelFormat, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType = WindowsRuntime]
$null = [Windows.Media.Ocr.OcrResult, Windows.Media.Ocr, ContentType = WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]

function Resolve-OcrEngine {
  param([string]$Hints)
  if (-not [string]::IsNullOrWhiteSpace($Hints)) {
    foreach ($tag in ($Hints -split ',')) {
      $trimmed = $tag.Trim()
      if ([string]::IsNullOrWhiteSpace($trimmed)) { continue }
      try {
        $lang = [Windows.Globalization.Language]::new($trimmed)
        if ([Windows.Media.Ocr.OcrEngine]::IsLanguageSupported($lang)) {
          $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
          if ($null -ne $engine) { return $engine }
        }
      } catch {
        # Ignore malformed hint and try remaining hints / profile fallback.
      }
    }
  }
  $profileEngine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  if ($null -ne $profileEngine) { return $profileEngine }

  $available = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages
  if ($null -ne $available -and $available.Count -gt 0) {
    return [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($available[0])
  }
  return $null
}

$ocrEngine = Resolve-OcrEngine -Hints $LanguageHints
if ($null -eq $ocrEngine) {
  @{
    unavailable = $true
    errorCode = "no_ocr_language_pack"
    text = ""
  } | ConvertTo-Json -Depth 4 -Compress
  exit 0
}

function Recognize-SoftwareBitmap {
  param($Bitmap, $Engine)
  $bgra = if ($Bitmap.BitmapPixelFormat -ne [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8) {
    [Windows.Graphics.Imaging.SoftwareBitmap]::Convert($Bitmap, [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8)
  } else {
    $Bitmap
  }
  try {
    $ocrRes = Await-WinRtAsync ($Engine.RecognizeAsync($bgra)) ([Windows.Media.Ocr.OcrResult])
    $lines = @()
    if ($null -ne $ocrRes -and $null -ne $ocrRes.Lines) {
      foreach ($line in $ocrRes.Lines) {
        if (-not [string]::IsNullOrWhiteSpace($line.Text)) {
          $lines += $line.Text
        }
      }
    }
    return ($lines -join "\`n")
  } finally {
    if ($bgra -ne $Bitmap) {
      $bgra.Dispose()
    }
  }
}

$resolvedPath = (Resolve-Path -LiteralPath $InputPath).Path
$storageFile = Await-WinRtAsync ([Windows.Storage.StorageFile]::GetFileFromPathAsync($resolvedPath)) ([Windows.Storage.StorageFile])

if ([System.IO.Path]::GetExtension($resolvedPath).ToLowerInvariant() -eq ".pdf") {
  $null = [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime]
  $null = [Windows.Data.Pdf.PdfPageRenderOptions, Windows.Data.Pdf, ContentType = WindowsRuntime]

  $pdfDoc = Await-WinRtAsync ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($storageFile)) ([Windows.Data.Pdf.PdfDocument])
  $totalPages = [int]$pdfDoc.PageCount
  $cappedPages = [Math]::Min($totalPages, [Math]::Max(1, $MaxPdfPages))
  $pageTexts = @()
  $pageMeta = @()

  for ($i = 0; $i -lt $cappedPages; $i++) {
    $page = $pdfDoc.GetPage([uint32]$i)
    $memStream = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
    try {
      $renderOpts = [Windows.Data.Pdf.PdfPageRenderOptions]::new()
      $renderOpts.DestinationWidth = [uint32]([Math]::Max(1, [Math]::Round($page.Size.Width * (200.0 / 72.0))))
      $renderOpts.DestinationHeight = [uint32]([Math]::Max(1, [Math]::Round($page.Size.Height * (200.0 / 72.0))))
      $renderTask = [System.WindowsRuntimeSystemExtensions]::AsTask($page.RenderToStreamAsync($memStream, $renderOpts))
      $renderTask.GetAwaiter().GetResult()
      $memStream.Seek(0)
      $decoder = Await-WinRtAsync ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($memStream)) ([Windows.Graphics.Imaging.BitmapDecoder])
      $softwareBitmap = Await-WinRtAsync ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
      try {
        $rawText = Recognize-SoftwareBitmap -Bitmap $softwareBitmap -Engine $ocrEngine
        $trimmed = $rawText.Trim()
        if ($trimmed.Length -gt 0) {
          $pageTexts += $trimmed
        }
        $pageMeta += @{
          page = ($i + 1)
          textLength = $trimmed.Length
        }
      } finally {
        $softwareBitmap.Dispose()
      }
    } finally {
      $memStream.Dispose()
      $page.Dispose()
    }
  }

  @{
    text = ($pageTexts -join "\`n\`n")
    metadata = @{
      pageCount = $totalPages
      pages = $pageMeta
    }
  } | ConvertTo-Json -Depth 6 -Compress
} else {
  $stream = Await-WinRtAsync ($storageFile.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  try {
    $decoder = Await-WinRtAsync ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $softwareBitmap = Await-WinRtAsync ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    try {
      $text = Recognize-SoftwareBitmap -Bitmap $softwareBitmap -Engine $ocrEngine
      @{
        text = $text
      } | ConvertTo-Json -Depth 4 -Compress
    } finally {
      $softwareBitmap.Dispose()
    }
  } finally {
    $stream.Dispose()
  }
}
`.trimStart();

const MIME_TO_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "image/tiff": ".tiff",
  "image/bmp": ".bmp",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "application/pdf": ".pdf",
};

function parseOcrMetadata(raw: unknown): OcrResultMetadata | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const pageCount =
    typeof obj["pageCount"] === "number" &&
    Number.isInteger(obj["pageCount"]) &&
    obj["pageCount"] >= 0
      ? obj["pageCount"]
      : undefined;

  let pages: OcrPageMetadata[] | undefined;
  if (Array.isArray(obj["pages"])) {
    const parsedPages: OcrPageMetadata[] = [];
    for (const item of obj["pages"]) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const p = item as Record<string, unknown>;
      if (
        typeof p["page"] === "number" &&
        Number.isInteger(p["page"]) &&
        p["page"] >= 1 &&
        typeof p["textLength"] === "number" &&
        Number.isInteger(p["textLength"]) &&
        p["textLength"] >= 0
      ) {
        parsedPages.push({
          page: p["page"],
          ...(typeof p["confidence"] === "number" && Number.isFinite(p["confidence"])
            ? { confidence: p["confidence"] }
            : {}),
          textLength: p["textLength"],
        });
      }
    }
    pages = parsedPages;
  }

  if (pageCount === undefined && pages === undefined) {
    return undefined;
  }
  return {
    ...(pageCount !== undefined ? { pageCount } : {}),
    ...(pages !== undefined ? { pages } : {}),
  };
}

export interface WindowsOcrExecOptions {
  timeout: number;
  maxBuffer: number;
}

export type WindowsOcrExecFileFn = (
  file: string,
  args: readonly string[],
  options: WindowsOcrExecOptions,
) => Promise<{ stdout: string; stderr?: string }>;

export interface WindowsOcrAdapterOptions {
  platform?: string;
  powershellBinaryPath?: string;
  maxBytes?: number;
  maxPdfPages?: number;
  timeoutMs?: number;
  execFileFn?: WindowsOcrExecFileFn;
  now?: () => number;
}

export class WindowsOcrAdapter implements OcrPort {
  private readonly platform: PlatformKind;
  private readonly powershellBinaryPath: string;
  private readonly maxBytes: number;
  private readonly maxPdfPages: number;
  private readonly timeoutMs: number;
  private readonly execFileFn: WindowsOcrExecFileFn;
  private readonly now: () => number;

  constructor(options: WindowsOcrAdapterOptions = {}) {
    this.platform = normalizePlatformKind(options.platform);
    this.powershellBinaryPath = options.powershellBinaryPath ?? "powershell.exe";
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_OCR_BYTES;
    const rawMaxPages = options.maxPdfPages ?? DEFAULT_MAX_OCR_PDF_PAGES;
    this.maxPdfPages =
      typeof rawMaxPages === "number" && Number.isFinite(rawMaxPages)
        ? Math.max(1, Math.trunc(rawMaxPages))
        : DEFAULT_MAX_OCR_PDF_PAGES;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_OCR_TIMEOUT_MS;
    this.execFileFn =
      options.execFileFn ??
      ((file, args, opts) =>
        execFileAsync(file, [...args], {
          timeout: opts.timeout,
          maxBuffer: opts.maxBuffer,
          encoding: "utf8",
          windowsHide: true,
        }));
    this.now = options.now ?? (() => Date.now());
  }

  supportsMimeType(mimeType: string): boolean {
    return isSupportedOcrMimeType(mimeType);
  }

  async extractText(input: OcrExtractInput): Promise<OcrResult> {
    const startMs = this.now();
    if (!this.supportsMimeType(input.mimeType)) {
      return {
        attachmentId: input.attachmentId,
        status: "unsupported_mime",
        text: "",
        engine: WINDOWS_OCR_ENGINE,
        durationMs: Math.max(0, this.now() - startMs),
      };
    }

    if (input.bytes.byteLength === 0) {
      return {
        attachmentId: input.attachmentId,
        status: "empty",
        text: "",
        engine: WINDOWS_OCR_ENGINE,
        durationMs: Math.max(0, this.now() - startMs),
      };
    }

    if (input.bytes.byteLength > this.maxBytes) {
      return {
        attachmentId: input.attachmentId,
        status: "too_large",
        text: "",
        engine: WINDOWS_OCR_ENGINE,
        durationMs: Math.max(0, this.now() - startMs),
      };
    }

    if (this.platform !== "windows") {
      return {
        attachmentId: input.attachmentId,
        status: "unavailable",
        text: "",
        engine: WINDOWS_OCR_ENGINE,
        durationMs: Math.max(0, this.now() - startMs),
      };
    }

    const tmpDir = fs.mkdtempSync(path.join(tmpdir(), "mnevie-win-ocr-"));
    try {
      fs.chmodSync(tmpDir, 0o700);
      const normalizedMime = normalizeOcrMimeType(input.mimeType);
      const ext = MIME_TO_EXT[normalizedMime] ?? ".img";
      const scriptPath = path.join(tmpDir, "recognize.ps1");
      const inputPath = path.join(tmpDir, `input${ext}`);
      fs.writeFileSync(scriptPath, WINDOWS_OCR_POWERSHELL_SCRIPT, { encoding: "utf8", mode: 0o600 });
      fs.writeFileSync(inputPath, input.bytes, { mode: 0o600 });

      const langArg =
        input.languageHints && input.languageHints.length > 0 ? input.languageHints.join(",") : "";
      const timeout = input.timeoutMs ?? this.timeoutMs;
      const args = [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        scriptPath,
        inputPath,
        langArg,
        String(this.maxPdfPages),
      ];

      const { stdout } = await this.execFileFn(this.powershellBinaryPath, args, {
        timeout,
        maxBuffer: 4 * 1024 * 1024,
      });

      const parsed = JSON.parse(stdout.trim()) as Record<string, unknown>;
      if (parsed["unavailable"] === true || parsed["errorCode"] === "no_ocr_language_pack") {
        return {
          attachmentId: input.attachmentId,
          status: "unavailable",
          text: "",
          engine: WINDOWS_OCR_ENGINE,
          durationMs: Math.max(0, this.now() - startMs),
          errorMessage:
            typeof parsed["errorCode"] === "string"
              ? parsed["errorCode"]
              : "Windows OCR language pack unavailable",
        };
      }

      const text = typeof parsed["text"] === "string" ? parsed["text"].trim() : "";
      const confidence =
        typeof parsed["confidence"] === "number" && Number.isFinite(parsed["confidence"])
          ? parsed["confidence"]
          : undefined;
      const metadata = parseOcrMetadata(parsed["metadata"]);

      return {
        attachmentId: input.attachmentId,
        status: text.length > 0 ? "ok" : "empty",
        text,
        ...(text.length > 0 && confidence !== undefined ? { confidence } : {}),
        engine: WINDOWS_OCR_ENGINE,
        durationMs: Math.max(0, this.now() - startMs),
        ...(metadata ? { metadata } : {}),
      };
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      const message = err instanceof Error ? err.message : String(err);
      const isUnavailable =
        code === "ENOENT" ||
        message.includes("no_ocr_language_pack") ||
        message.includes("Windows.Media.Ocr");
      return {
        attachmentId: input.attachmentId,
        status: isUnavailable ? "unavailable" : "error",
        text: "",
        engine: WINDOWS_OCR_ENGINE,
        durationMs: Math.max(0, this.now() - startMs),
        errorMessage: message,
      };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}
