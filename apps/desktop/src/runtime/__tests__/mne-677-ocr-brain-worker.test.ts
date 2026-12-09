import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { OcrExtractInput, OcrPort, OcrResult } from "@mnevie/brain-intake";
import type { ParentPortLike, WorkerProcessTransport } from "../brain-ipc-protocol.js";
import { BrainWorkerHost } from "../brain-worker-host.js";
import { createBrainWorkerController } from "../brain-worker.js";
import { createInMemorySecretStore } from "@mnevie/connector-kit/platform";
import { afterEach, describe, expect, it } from "vitest";

function createInMemoryWorkerPair(): {
  hostTransport: WorkerProcessTransport;
  workerPort: ParentPortLike;
} {
  const hostListeners = new Set<(msg: unknown) => void>();
  const exitListeners = new Set<(code: number) => void>();
  const workerListeners = new Set<(ev: { data: unknown; ports?: unknown[] }) => void>();
  let closed = false;

  const workerPort: ParentPortLike = {
    postMessage(message: unknown) {
      if (closed) return;
      queueMicrotask(() => {
        if (closed) return;
        for (const l of hostListeners) l(message);
      });
    },
    on(_event, listener) {
      workerListeners.add(listener);
    },
    off(_event, listener) {
      workerListeners.delete(listener);
    },
  };

  const hostTransport: WorkerProcessTransport = {
    pid: process.pid,
    postMessage(message: unknown, transferPorts?: readonly unknown[]) {
      if (closed) return;
      const ports = transferPorts ? [...transferPorts] : undefined;
      queueMicrotask(() => {
        if (closed) return;
        for (const l of workerListeners) l({ data: message, ports });
      });
    },
    onMessage(listener) {
      hostListeners.add(listener);
      return () => hostListeners.delete(listener);
    },
    onExit(listener) {
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
    kill() {
      if (!closed) {
        closed = true;
        for (const l of exitListeners) l(0);
      }
      return true;
    },
  };

  return { hostTransport, workerPort };
}

class StubMultiFormatOcrPort implements OcrPort {
  readonly calls: OcrExtractInput[] = [];

  supportsMimeType(mimeType: string): boolean {
    return mimeType === "image/png" || mimeType === "application/pdf";
  }

  async extractText(req: OcrExtractInput): Promise<OcrResult> {
    this.calls.push(req);
    if (req.attachmentId === "att_low_conf") {
      return {
        attachmentId: req.attachmentId,
        status: "ok",
        text: "unclear",
        confidence: 0.12,
        engine: "stub",
        durationMs: 4,
      };
    }
    if (req.mimeType === "application/pdf") {
      return {
        attachmentId: req.attachmentId,
        status: "ok",
        text: "Invoice #8841 Total $240.00 due Friday",
        confidence: 0.94,
        engine: "stub",
        durationMs: 18,
        metadata: {
          pageCount: 2,
          pages: [
            { page: 1, confidence: 0.96, textLength: 24 },
            { page: 2, confidence: 0.92, textLength: 17 },
          ],
        },
      };
    }
    return {
      attachmentId: req.attachmentId,
      status: "ok",
      text: "Gate code 4812 for Thursday delivery",
      confidence: 0.91,
      engine: "stub",
      durationMs: 9,
    };
  }
}

describe("MNE-677 BrainWorker OCR attachment intake & local-only retention", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix = "mnevie-677-ocr-"): string {
    const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  for (const useSqliteVault of [false, true] as const) {
    it(`extracts text from image and PDF attachments, stores locally, and enforces localOnly=true on OCR success (useSqliteVault=${String(useSqliteVault)})`, async () => {
      const vaultDir = makeTempDir();
      const ocrPort = new StubMultiFormatOcrPort();
      const pair = createInMemoryWorkerPair();
      const controller = createBrainWorkerController(pair.workerPort, {
        secretStore: createInMemorySecretStore(),
        ocrPort,
        minOcrConfidence: 0.3,
      });
      const host = new BrainWorkerHost({ transport: pair.hostTransport });

      try {
        await host.waitUntilReady();
        await host.init({
          deviceId: "mac-ocr-test",
          vaultDir,
          useSqliteVault,
        });

        const res = await controller.captureWithAttachments({
          requestId: "req-ocr-1",
          connectorId: "synthetic-messages",
          sourceAccountId: "acct-ocr-1",
          channelId: "ch-ocr-1",
          cursorCheckpoint: "seq:1",
          observedLeaseGeneration: 1,
          events: [
            {
              sourceEventId: "evt-ocr-img",
              kind: "message.created",
              occurredAt: "2026-12-09T10:00:00.000Z",
              mode: "live",
              conversation: { externalId: "conv-ocr-1", type: "direct" },
              direction: "inbound",
              sender: {
                externalId: "+15550000801",
                displayName: "Sender",
                isSelf: false,
                identifiers: [{ type: "phone_e164", value: "+15550000801" }],
              },
              message: {
                transport: "imessage",
                contentType: "image",
                text: "See gate note and PDF invoice",
                attachments: [
                  {
                    kind: "image",
                    uploaded: false,
                    mimeType: "image/png",
                    fileName: "gate-note.png",
                  },
                  {
                    kind: "document",
                    uploaded: false,
                    mimeType: "application/pdf",
                    fileName: "invoice-8841.pdf",
                  },
                  {
                    kind: "image",
                    uploaded: false,
                    mimeType: "image/png",
                    fileName: "blurry.png",
                  },
                ],
              },
            },
          ],
          attachmentPayloads: {
            "evt-ocr-img:0": {
              attachmentId: "att_img_1",
              mimeType: "image/png",
              fileName: "gate-note.png",
              bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
            },
            "evt-ocr-img:1": {
              attachmentId: "att_pdf_1",
              mimeType: "application/pdf",
              fileName: "invoice-8841.pdf",
              bytes: Buffer.from("%PDF-1.4\n%stub\n", "utf8"),
            },
            "evt-ocr-img:2": {
              attachmentId: "att_low_conf",
              mimeType: "image/png",
              fileName: "blurry.png",
              bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x01]),
            },
          },
          runOcr: true,
        });

        expect(res.response.ok).toBe(true);
        expect(res.ocrResults).toHaveLength(3);
        expect(ocrPort.calls.map((c) => c.mimeType)).toEqual([
          "image/png",
          "application/pdf",
          "image/png",
        ]);

        // Image + PDF succeeded => raw bytes stay strictly localOnly=true and NOT flagged for cloud upload.
        const imgRetention = controller.getAttachmentRetention("att_img_1");
        expect(imgRetention).toMatchObject({
          attachmentId: "att_img_1",
          mimeType: "image/png",
          localOnly: true,
          shouldUploadRawToCloud: false,
          ocrStatus: "ok",
          extractedText: "Gate code 4812 for Thursday delivery",
        });

        const pdfRetention = controller.getAttachmentRetention("att_pdf_1");
        expect(pdfRetention).toMatchObject({
          attachmentId: "att_pdf_1",
          mimeType: "application/pdf",
          localOnly: true,
          shouldUploadRawToCloud: false,
          ocrStatus: "ok",
          extractedText: "Invoice #8841 Total $240.00 due Friday",
          metadata: {
            pageCount: 2,
          },
        });

        // Low-confidence attachment falls back to cloud-upload eligible (localOnly=false).
        const lowRetention = controller.getAttachmentRetention("att_low_conf");
        expect(lowRetention).toMatchObject({
          attachmentId: "att_low_conf",
          localOnly: false,
          shouldUploadRawToCloud: true,
          ocrStatus: "ok",
        });

        // Extracted OCR text is stored locally in facts + attachment bytes stored locally.
        const storage = controller.getActiveStoragePort();
        const ocrFacts = await storage.facts.list({ subjectId: "attachment" });
        expect(ocrFacts.map((f) => f.id).sort()).toEqual(["ocr_fact_att_img_1", "ocr_fact_att_pdf_1"]);
        expect(ocrFacts.find((f) => f.id === "ocr_fact_att_pdf_1")?.objectValue).toContain(
          "Invoice #8841",
        );

        const storedPdfAttachment = await storage.getEvidenceAttachment("att_pdf_1");
        expect(storedPdfAttachment?.mimeType).toBe("application/pdf");
        expect(storedPdfAttachment?.byteSize).toBeGreaterThan(0);
      } finally {
        controller.dispose();
        await host.stop();
      }
    });
  }
});
