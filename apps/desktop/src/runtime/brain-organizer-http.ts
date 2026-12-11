import {
  AckPendingInboxResultSchema,
  BackupWatermarkResponseSchema,
  BrainVersionHandshakeResponseSchema,
  ClarificationsResolveResultSchema,
  ClarificationsSubmitResultSchema,
  MinimumSpaceSchema,
  PendingInboxAttachmentDownloadResultSchema,
  PendingInboxBatchSchema,
  ProposalsUpsertResponseSchema,
  ProposalsWithdrawResponseSchema,
  ScopedOrganizerSearchResponseSchema,
  SignedPromptBundleSchema,
  SpaceAudienceComparisonResultSchema,
  SubmitContactUpdateProposalResponseSchema,
  WriterLeaseSnapshotSchema,
  type AckPendingInboxRequest,
  type AckPendingInboxResult,
  type BackupWatermarkRequest,
  type BackupWatermarkResponse,
  type BrainVersionHandshakeRequest,
  type BrainVersionHandshakeResponse,
  type CircleParticipant,
  type ClarificationsResolveRequest,
  type ClarificationsResolveResult,
  type ClarificationsSubmitRequest,
  type ClarificationsSubmitResult,
  type DerivedProfileSnapshot,
  type MinimumSpaceOutput,
  type OrganizerPort,
  type OrganizerProfileState,
  type PendingInboxAttachmentDownloadResult,
  type PendingInboxBatch,
  type ProposalsUpsertRequest,
  type ProposalsUpsertResponse,
  type ProposalsWithdrawRequest,
  type ProposalsWithdrawResponse,
  type ScopedOrganizerSearchRequest,
  type ScopedOrganizerSearchResponse,
  type SignedPromptBundle,
  type SpaceAudienceComparisonResult,
  type SubmitContactUpdateProposalRequest,
  type SubmitContactUpdateProposalResponse,
  type WriterLeaseAcquireRequest,
  type WriterLeaseHeartbeatRequest,
  type WriterLeaseReleaseRequest,
  type WriterLeaseSnapshot,
} from "@mnevie/brain-ports";
import { z } from "zod";
import {
  BrainInferenceHttpError,
  BrainInferenceUnavailableError,
} from "./brain-inference-http.js";

const SpacesListResponseWireSchema = z.object({
  spaces: z.array(MinimumSpaceSchema),
});

export interface BrainOrganizerHttpAdapterOptions {
  getDashboardBaseUrl: () => string | undefined;
  getAuthToken: () => string | undefined;
  getBrainVersion?: () => string | undefined;
  getDeviceId?: () => string | undefined;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  onHttpStatus?: (status: number, body: unknown) => void;
  onAuthRejected?: (status: 401 | 403, code: string) => void;
}

function combineSignals(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([signal, timeoutSignal]);
  }
  return signal;
}

export class BrainOrganizerHttpAdapter implements OrganizerPort {
  private readonly getDashboardBaseUrl: () => string | undefined;
  private readonly getAuthToken: () => string | undefined;
  private readonly getBrainVersion?: () => string | undefined;
  private readonly getDeviceId?: () => string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly onHttpStatus?: (status: number, body: unknown) => void;
  private readonly onAuthRejected?: (status: 401 | 403, code: string) => void;

  constructor(options: BrainOrganizerHttpAdapterOptions) {
    this.getDashboardBaseUrl = options.getDashboardBaseUrl;
    this.getAuthToken = options.getAuthToken;
    this.getBrainVersion = options.getBrainVersion;
    this.getDeviceId = options.getDeviceId;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.onHttpStatus = options.onHttpStatus;
    this.onAuthRejected = options.onAuthRejected;
  }

  isConfigured(): boolean {
    const base = this.getDashboardBaseUrl()?.trim();
    const token = this.getAuthToken()?.trim();
    return Boolean(base && token);
  }

  private requireAuth(): { baseUrl: string; authToken: string } {
    const rawBase = this.getDashboardBaseUrl()?.trim();
    const authToken = this.getAuthToken()?.trim();
    if (!rawBase || !authToken) {
      throw new BrainInferenceUnavailableError(
        "accountless_or_unconfigured",
        "Cloud Organizer requires an authenticated dashboard session.",
      );
    }
    return {
      baseUrl: rawBase.replace(/\/+$/, ""),
      authToken,
    };
  }

  private buildHeaders(
    authToken: string,
    extra: Record<string, string> = {},
  ): Record<string, string> {
    const brainVersion = this.getBrainVersion?.()?.trim();
    const deviceId = this.getDeviceId?.()?.trim();
    return {
      Authorization: `Bearer ${authToken}`,
      ...(brainVersion ? { "x-mnevie-brain-version": brainVersion } : {}),
      ...(deviceId ? { "x-mnevie-device-id": deviceId } : {}),
      ...extra,
    };
  }

  private async requestJson<T>(
    method: "GET" | "POST" | "PUT",
    apiPath: string,
    payload?: unknown,
    options: { signal?: AbortSignal; allow409?: boolean; allow404?: boolean } = {},
  ): Promise<{ status: number; body: T }> {
    const { baseUrl, authToken } = this.requireAuth();
    const mergedSignal = combineSignals(options.signal, this.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(`${baseUrl}${apiPath}`, {
        method,
        headers: this.buildHeaders(
          authToken,
          payload !== undefined ? { "Content-Type": "application/json" } : {},
        ),
        ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
        signal: mergedSignal,
      });
    } catch (err) {
      if (err instanceof BrainInferenceUnavailableError || err instanceof BrainInferenceHttpError) {
        throw err;
      }
      throw new BrainInferenceUnavailableError(
        "network_offline",
        err instanceof Error ? err.message : "Network error calling Mnevie Cloud Organizer",
      );
    }

    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (options.allow404 && res.status === 404) {
      return { status: 404, body: null as T };
    }
    if (options.allow409 && res.status === 409 && body !== null) {
      return { status: 409, body: body as T };
    }
    if (!res.ok) {
      this.onHttpStatus?.(res.status, body);
      const errorCode =
        typeof body?.["error"] === "string" ? body["error"] : `http_${res.status}`;
      if (
        res.status === 401 ||
        (res.status === 403 &&
          (errorCode === "unauthorized" ||
            errorCode === "unauthenticated" ||
            errorCode === "invalid_token"))
      ) {
        this.onAuthRejected?.(res.status, errorCode);
      }
      const message =
        typeof body?.["message"] === "string"
          ? body["message"]
          : `Cloud Organizer request failed (${res.status})`;
      throw new BrainInferenceHttpError({
        status: res.status,
        errorCode,
        message,
        body,
      });
    }

    return { status: res.status, body: body as T };
  }

  async handshake(req: BrainVersionHandshakeRequest): Promise<BrainVersionHandshakeResponse> {
    const { body } = await this.requestJson<unknown>(
      "POST",
      "/api/mobile/brain/handshake",
      req,
    );
    return BrainVersionHandshakeResponseSchema.parse(body);
  }

  async acquireLease(req: WriterLeaseAcquireRequest): Promise<WriterLeaseSnapshot> {
    const { body } = await this.requestJson<unknown>(
      "POST",
      "/api/mobile/brain/lease",
      {
        action: "acquire",
        brainDeviceId: req.brainDeviceId,
        ...(req.ttlMs !== undefined ? { ttlMs: req.ttlMs } : {}),
        ...(req.takeover !== undefined ? { takeover: req.takeover } : {}),
      },
    );
    return WriterLeaseSnapshotSchema.parse(body);
  }

  async heartbeatLease(req: WriterLeaseHeartbeatRequest): Promise<WriterLeaseSnapshot> {
    const { body } = await this.requestJson<unknown>(
      "POST",
      "/api/mobile/brain/lease",
      {
        action: "heartbeat",
        leaseId: req.leaseId,
        brainDeviceId: req.brainDeviceId,
        writerGeneration: req.writerGeneration,
        ...(req.ttlMs !== undefined ? { ttlMs: req.ttlMs } : {}),
      },
    );
    return WriterLeaseSnapshotSchema.parse(body);
  }

  async releaseLease(req: WriterLeaseReleaseRequest): Promise<WriterLeaseSnapshot> {
    const { body } = await this.requestJson<unknown>(
      "POST",
      "/api/mobile/brain/lease",
      {
        action: "release",
        leaseId: req.leaseId,
        brainDeviceId: req.brainDeviceId,
        writerGeneration: req.writerGeneration,
      },
    );
    return WriterLeaseSnapshotSchema.parse(body);
  }

  async searchScopedOrganizerState(
    req: ScopedOrganizerSearchRequest,
  ): Promise<ScopedOrganizerSearchResponse> {
    const { body } = await this.requestJson<unknown>(
      "POST",
      "/api/mobile/organizer/search",
      req,
    );
    return ScopedOrganizerSearchResponseSchema.parse(body);
  }

  async upsertProposal(req: ProposalsUpsertRequest): Promise<ProposalsUpsertResponse> {
    const { body } = await this.requestJson<unknown>(
      "POST",
      "/api/mobile/brain/proposals/upsert",
      req,
      { allow409: true },
    );
    return ProposalsUpsertResponseSchema.parse(body);
  }

  async withdrawProposal(req: ProposalsWithdrawRequest): Promise<ProposalsWithdrawResponse> {
    const { body } = await this.requestJson<unknown>(
      "POST",
      "/api/mobile/brain/proposals/withdraw",
      req,
      { allow409: true },
    );
    return ProposalsWithdrawResponseSchema.parse(body);
  }

  async submitClarification(req: ClarificationsSubmitRequest): Promise<ClarificationsSubmitResult> {
    const { body } = await this.requestJson<unknown>(
      "POST",
      "/api/mobile/brain/clarifications/submit",
      req,
      { allow409: true },
    );
    return ClarificationsSubmitResultSchema.parse(body);
  }

  async resolveClarification(
    req: ClarificationsResolveRequest,
  ): Promise<ClarificationsResolveResult> {
    const { body } = await this.requestJson<unknown>(
      "POST",
      "/api/mobile/brain/clarifications/resolve",
      req,
      { allow409: true },
    );
    return ClarificationsResolveResultSchema.parse(body);
  }

  async submitContactUpdateProposal(
    req: SubmitContactUpdateProposalRequest,
  ): Promise<SubmitContactUpdateProposalResponse> {
    const { body } = await this.requestJson<unknown>(
      "POST",
      "/api/mobile/brain/actions/contact-proposals",
      req,
      { allow409: true },
    );
    return SubmitContactUpdateProposalResponseSchema.parse(body);
  }

  async listSpaces(): Promise<MinimumSpaceOutput[]> {
    const { body } = await this.requestJson<unknown>("GET", "/api/mobile/spaces");
    return SpacesListResponseWireSchema.parse(body).spaces;
  }

  async compareAudience(
    circleParticipants: CircleParticipant[],
    targetSpaceId?: string,
  ): Promise<SpaceAudienceComparisonResult> {
    const { body } = await this.requestJson<unknown>(
      "POST",
      "/api/mobile/spaces/compare",
      {
        circleParticipants,
        ...(targetSpaceId ? { targetSpaceId } : {}),
      },
    );
    return SpaceAudienceComparisonResultSchema.parse(body);
  }

  async getOrganizerProfile(): Promise<OrganizerProfileState> {
    const { body } = await this.requestJson<OrganizerProfileState>(
      "GET",
      "/api/mobile/brain/organizer-profile",
    );
    return body;
  }

  async pushDerivedProfileSnapshot(
    snapshot: DerivedProfileSnapshot,
  ): Promise<{ accepted: boolean; profileRevision: number }> {
    const { body } = await this.requestJson<{ accepted: boolean; profileRevision: number }>(
      "PUT",
      "/api/mobile/brain/organizer-profile",
      snapshot,
    );
    return body;
  }

  async pullPendingInbox(
    cursor: string | null,
    limit: number,
    options?: { afterSeq?: number; includeDeliveredRecoverable?: boolean },
  ): Promise<PendingInboxBatch> {
    const afterSeq = options?.afterSeq ?? (cursor ? Number(cursor) || 0 : 0);
    const params = new URLSearchParams({
      afterSeq: String(afterSeq),
      limit: String(limit),
    });
    const { body } = await this.requestJson<unknown>(
      "GET",
      `/api/mobile/brain/inbox?${params.toString()}`,
    );
    return PendingInboxBatchSchema.parse(body);
  }

  async ackPendingInbox(
    itemIdsOrReq: readonly string[] | AckPendingInboxRequest,
    writerGeneration?: number,
  ): Promise<AckPendingInboxResult> {
    const payload = Array.isArray(itemIdsOrReq)
      ? {
          itemIds: [...itemIdsOrReq],
          ...(writerGeneration !== undefined ? { writerGeneration } : {}),
        }
      : itemIdsOrReq;
    const { body } = await this.requestJson<unknown>(
      "POST",
      "/api/mobile/brain/inbox/ack",
      payload,
      { allow409: true },
    );
    return AckPendingInboxResultSchema.parse(body);
  }

  async markBackupWatermark(req: BackupWatermarkRequest): Promise<BackupWatermarkResponse> {
    const { body } = await this.requestJson<unknown>(
      "POST",
      "/api/mobile/brain/inbox/backup-watermark",
      req,
    );
    return BackupWatermarkResponseSchema.parse(body);
  }

  async downloadPendingInboxAttachment(req: {
    attachmentId: string;
  }): Promise<PendingInboxAttachmentDownloadResult | null> {
    const { status, body } = await this.requestJson<unknown>(
      "GET",
      `/api/mobile/brain/inbox/attachments/${encodeURIComponent(req.attachmentId)}`,
      undefined,
      { allow404: true },
    );
    if (status === 404 || body === null) return null;
    return PendingInboxAttachmentDownloadResultSchema.parse(body);
  }

  async fetchPromptBundle(req: {
    agentId: string;
    signal?: AbortSignal;
  }): Promise<SignedPromptBundle> {
    const params = new URLSearchParams({ agentId: req.agentId });
    const { body } = await this.requestJson<unknown>(
      "GET",
      `/api/mobile/brain/prompt-bundle?${params.toString()}`,
      undefined,
      { signal: req.signal },
    );
    return SignedPromptBundleSchema.parse(body);
  }
}
