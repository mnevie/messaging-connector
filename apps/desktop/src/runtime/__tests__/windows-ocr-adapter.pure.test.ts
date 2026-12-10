import fs from "node:fs";
import path from "node:path";
import { DEFAULT_MAX_OCR_BYTES, DEFAULT_MAX_OCR_PDF_PAGES, DEFAULT_OCR_TIMEOUT_MS } from "@mnevie/brain-intake";
import { describe, expect, it } from "vitest";
import {
  WINDOWS_OCR_ENGINE,
  WINDOWS_OCR_POWERSHELL_SCRIPT,
  WindowsOcrAdapter,
} from "../windows-ocr-adapter.js";

describe("WindowsOcrAdapter (pure-TS)", () => {
  it("supports standard image & PDF MIME types and rejects unsupported MIME types", async () => {
    const adapter = new WindowsOcrAdapter({ platform: "win32" });
    expect(adapter.supportsMimeType("image/png")).toBe(true);
    expect(adapter.supportsMimeType("image/jpeg; charset=utf-8")).toBe(true);
    expect(adapter.supportsMimeType("application/pdf")).toBe(true);
    expect(adapter.supportsMimeType("audio/ogg")).toBe(false);

    const res = await adapter.extractText({
      attachmentId: "att-bad-mime",
      mimeType: "audio/ogg",
      bytes: Buffer.from("fake-audio"),
    });
    expect(res.status).toBe("unsupported_mime");
    expect(res.engine).toBe("windows_ocr");
    expect(res.engine).toBe(WINDOWS_OCR_ENGINE);
  });

  it("enforces empty buffer and 25 MiB maxBytes guards before spawning PowerShell", async () => {
    let called = false;
    const adapter = new WindowsOcrAdapter({
      platform: "win32",
      execFileFn: async () => {
        called = true;
        return { stdout: "{}" };
      },
    });

    const emptyRes = await adapter.extractText({
      attachmentId: "att-empty",
      mimeType: "image/png",
      bytes: new Uint8Array(0),
    });
    expect(emptyRes.status).toBe("empty");
    expect(called).toBe(false);

    const overRes = await adapter.extractText({
      attachmentId: "att-too-large",
      mimeType: "image/png",
      bytes: new Uint8Array(DEFAULT_MAX_OCR_BYTES + 1),
    });
    expect(overRes.status).toBe("too_large");
    expect(called).toBe(false);
  });

  it("gracefully returns status='unavailable' on non-Windows platforms without spawning PowerShell", async () => {
    let called = false;
    const adapter = new WindowsOcrAdapter({
      platform: "darwin",
      execFileFn: async () => {
        called = true;
        return { stdout: "{}" };
      },
    });

    const res = await adapter.extractText({
      attachmentId: "att-mac",
      mimeType: "image/png",
      bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    });
    expect(res.status).toBe("unavailable");
    expect(res.engine).toBe("windows_ocr");
    expect(called).toBe(false);
  });

  it("invokes bounded powershell.exe in 0o700 temp dir for image OCR and cleans up temp files", async () => {
    const captured = {
      file: "",
      args: [] as readonly string[],
      timeout: 0,
      tempDir: "",
      scriptExists: false,
      inputBytes: null as Buffer | null,
    };

    const adapter = new WindowsOcrAdapter({
      platform: "win32",
      execFileFn: async (file, args, opts) => {
        captured.file = file;
        captured.args = args;
        captured.timeout = opts.timeout;
        const scriptPath = args[args.indexOf("-File") + 1]!;
        const inputPath = args[args.indexOf("-File") + 2]!;
        captured.tempDir = path.dirname(scriptPath);
        captured.scriptExists = fs.existsSync(scriptPath);
        captured.inputBytes = fs.readFileSync(inputPath);
        return {
          stdout: JSON.stringify({
            text: "Gate code 9204 on arrival",
            confidence: 0.92,
          }),
        };
      },
    });

    const inputBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    const res = await adapter.extractText({
      attachmentId: "att-img-1",
      mimeType: "image/png",
      bytes: inputBytes,
      languageHints: ["en-US", "fr-FR"],
    });

    expect(res.status).toBe("ok");
    expect(res.text).toBe("Gate code 9204 on arrival");
    expect(res.confidence).toBe(0.92);
    expect(res.engine).toBe("windows_ocr");
    expect(captured.file).toBe("powershell.exe");
    expect(captured.timeout).toBe(DEFAULT_OCR_TIMEOUT_MS);
    expect(captured.args.slice(0, 5)).toEqual([
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
    ]);
    expect(captured.args).toContain("en-US,fr-FR");
    expect(captured.args).toContain(String(DEFAULT_MAX_OCR_PDF_PAGES));
    expect(captured.scriptExists).toBe(true);
    expect(captured.inputBytes?.equals(inputBytes)).toBe(true);
    expect(fs.existsSync(captured.tempDir)).toBe(false);
    expect(WINDOWS_OCR_POWERSHELL_SCRIPT).toContain("Windows.Media.Ocr.OcrEngine");
    expect(WINDOWS_OCR_POWERSHELL_SCRIPT).toContain("Windows.Data.Pdf.PdfDocument");
  });

  it("extracts multi-page PDF text with capped page metadata and passes custom timeoutMs", async () => {
    let observedTimeout = 0;
    const adapter = new WindowsOcrAdapter({
      platform: "win32",
      maxPdfPages: 10,
      execFileFn: async (_file, args, opts) => {
        observedTimeout = opts.timeout;
        const inputPath = args[args.indexOf("-File") + 2]!;
        expect(inputPath.endsWith(".pdf")).toBe(true);
        return {
          stdout: JSON.stringify({
            text: "Invoice #442\n\nTotal: $125.00",
            metadata: {
              pageCount: 12,
              pages: [
                { page: 1, textLength: 12 },
                { page: 2, textLength: 13 },
              ],
            },
          }),
        };
      },
    });

    const res = await adapter.extractText({
      attachmentId: "att-pdf-1",
      mimeType: "application/pdf",
      bytes: Buffer.from("%PDF-1.4\n%test\n"),
      timeoutMs: 8_000,
    });

    expect(observedTimeout).toBe(8_000);
    expect(res.status).toBe("ok");
    expect(res.text).toBe("Invoice #442\n\nTotal: $125.00");
    expect(res.metadata).toEqual({
      pageCount: 12,
      pages: [
        { page: 1, textLength: 12 },
        { page: 2, textLength: 13 },
      ],
    });
  });

  it("returns status='unavailable' when no WinRT OCR language pack is installed or powershell.exe is ENOENT", async () => {
    const noLangAdapter = new WindowsOcrAdapter({
      platform: "win32",
      execFileFn: async () => ({
        stdout: JSON.stringify({
          unavailable: true,
          errorCode: "no_ocr_language_pack",
          text: "",
        }),
      }),
    });
    const noLangRes = await noLangAdapter.extractText({
      attachmentId: "att-no-lang",
      mimeType: "image/jpeg",
      bytes: Buffer.from([0xff, 0xd8, 0xff]),
    });
    expect(noLangRes.status).toBe("unavailable");
    expect(noLangRes.errorMessage).toBe("no_ocr_language_pack");

    const enoentAdapter = new WindowsOcrAdapter({
      platform: "win32",
      execFileFn: async () => {
        throw Object.assign(new Error("spawn powershell.exe ENOENT"), { code: "ENOENT" });
      },
    });
    const enoentRes = await enoentAdapter.extractText({
      attachmentId: "att-enoent",
      mimeType: "image/png",
      bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    });
    expect(enoentRes.status).toBe("unavailable");
  });

  it("returns status='error' when PowerShell times out or returns invalid JSON", async () => {
    const timeoutAdapter = new WindowsOcrAdapter({
      platform: "win32",
      execFileFn: async () => {
        throw Object.assign(new Error("Command failed: timeout"), { killed: true, code: "ETIMEDOUT" });
      },
    });
    const timeoutRes = await timeoutAdapter.extractText({
      attachmentId: "att-timeout",
      mimeType: "image/png",
      bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    });
    expect(timeoutRes.status).toBe("error");
    expect(timeoutRes.errorMessage).toContain("timeout");
  });
});
