import { randomUUID } from "node:crypto";
import {
  InferenceUsageSchema,
  SignedPromptBundleSchema,
  type AgentTurnRequest,
  type EmbeddingPort,
  type EntailmentRequest,
  type GenerateStructuredRequest,
  type InferenceAgentTurnResponse,
  type InferenceEntailmentResult,
  type InferencePort,
  type InferenceResponse,
  type InferenceUsage,
  type SignedPromptBundle,
  type TranscribeAudioRequest,
  type TranscribeAudioResponse,
} from "@mnevie/brain-ports";
import {
  ShadowParityTelemetryEventSchema,
  assertContentFreeTelemetry,
  type ShadowParityTelemetryEvent,
} from "@mnevie/brain-actions";
import type { z } from "zod";

const OTLP_FORBIDDEN_KEY_SEGMENTS = new Set([
  "prompt",
  "prompts",
  "systemprompt",
  "userprompt",
  "messages",
  "message",
  "messagetext",
  "text",
  "excerpt",
  "evidenceexcerpt",
  "transcript",
  "utterance",
  "description",
  "snippet",
  "subject",
  "summary",
  "notes",
  "preview",
  "body",
  "email",
  "phone",
  "displayname",
  "sendername",
  "recipient",
  "conversationtitle",
  "evidencesnippet",
  "questiontext",
  "rawtext",
  "content",
  "payload",
  "title",
  "arguments",
  "result",
  "attachment",
  "attachments",
  "filename",
  "originalname",
  "attachmentname",
  "attachmenttext",
  "toolarguments",
  "toolargs",
  "toolresults",
  "toolresult",
  "toolcalls",
  "toolcall",
  "rawinput",
  "rawoutput",
  "userinput",
  "assistantoutput",
  "errorstack",
  "stack",
  "authorization",
  "token",
  "cookie",
  "apikey",
  "secret",
  "password",
]);

const OTLP_ALLOWLISTED_KEYS = new Set([
  "promptbundleversion",
  "promptversion",
]);

const OTLP_ANY_VALUE_KEYS = new Set([
  "stringValue",
  "boolValue",
  "intValue",
  "doubleValue",
  "arrayValue",
  "kvlistValue",
  "bytesValue",
]);

function normalizeOtlpKey(rawKey: string): string {
  return rawKey.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isOtlpAnyValueObject(val: unknown): val is Record<string, unknown> {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  const keys = Object.keys(val);
  return keys.length > 0 && keys.every((k) => OTLP_ANY_VALUE_KEYS.has(k));
}

function isForbiddenOtlpKey(rawKey: string): boolean {
  const whole = normalizeOtlpKey(rawKey);
  if (OTLP_ALLOWLISTED_KEYS.has(whole)) {
    return false;
  }
  if (OTLP_FORBIDDEN_KEY_SEGMENTS.has(whole)) {
    return true;
  }
  for (const dotSeg of rawKey.split(".")) {
    const normDot = normalizeOtlpKey(dotSeg);
    if (!normDot || OTLP_ALLOWLISTED_KEYS.has(normDot)) {
      continue;
    }
    if (OTLP_FORBIDDEN_KEY_SEGMENTS.has(normDot)) {
      return true;
    }
    for (const subSeg of dotSeg.split(/[_-]+/)) {
      const normSub = normalizeOtlpKey(subSeg);
      if (normSub && OTLP_FORBIDDEN_KEY_SEGMENTS.has(normSub)) {
        return true;
      }
    }
  }
  return false;
}

const OTLP_SECRET_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9_.-]{12,}/i,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bre_[A-Za-z0-9_]{20,}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

function assertNoOtlpContentOrSecretLeaks(value: unknown, path = "$"): void {
  if (value === null || value === undefined) return;
  if (typeof value === "string") {
    for (const pattern of OTLP_SECRET_PATTERNS) {
      if (pattern.test(value)) {
        throw new Error(`OTLP telemetry privacy violation at ${path}: secret/credential detected`);
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoOtlpContentOrSecretLeaks(value[i], `${path}[${i}]`);
    }
    return;
  }
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    if (typeof rec["key"] === "string" && isForbiddenOtlpKey(rec["key"])) {
      throw new Error(
        `OTLP telemetry privacy violation at ${path}.key: forbidden attribute "${rec["key"]}"`,
      );
    }
    if (
      typeof rec["name"] === "string" &&
      /\.(scope|spans\[\d+\]|events\[\d+\])$/.test(path) &&
      isForbiddenOtlpKey(rec["name"])
    ) {
      throw new Error(
        `OTLP telemetry privacy violation at ${path}.name: forbidden name "${rec["name"]}"`,
      );
    }
    for (const [k, v] of Object.entries(rec)) {
      const norm = normalizeOtlpKey(k);
      const isStructuralOtlpLogRecordBody =
        norm === "body" && /\.logRecords\[\d+\]$/.test(path) && isOtlpAnyValueObject(v);
      if (!isStructuralOtlpLogRecordBody && isForbiddenOtlpKey(k)) {
        throw new Error(`OTLP telemetry privacy violation at ${path}.${k}: forbidden key "${k}"`);
      }
      assertNoOtlpContentOrSecretLeaks(v, `${path}.${k}`);
      if (k === "bytesValue" && typeof v === "string" && v.trim().length > 0) {
        let decodedBytesText: string | null = null;
        try {
          const normalizedB64 = v.trim().replace(/-/g, "+").replace(/_/g, "/");
          const padded = normalizedB64.padEnd(Math.ceil(normalizedB64.length / 4) * 4, "=");
          const buf = Buffer.from(padded, "base64");
          if (buf.byteLength > 0) {
            decodedBytesText = buf.toString("utf8");
          }
        } catch {
          // Ignore invalid base64 decode errors ONLY; never swallow privacy leak assertions below.
        }
        if (decodedBytesText !== null) {
          assertContentFreeTelemetry(decodedBytesText, `${path}.bytesValue[decoded]`);
          assertNoOtlpContentOrSecretLeaks(decodedBytesText, `${path}.bytesValue[decoded]`);
          let decodedJson: unknown = null;
          let hasDecodedJson = false;
          try {
            const parsed = JSON.parse(decodedBytesText) as unknown;
            if (parsed && typeof parsed === "object") {
              decodedJson = parsed;
              hasDecodedJson = true;
            }
          } catch {
            // Non-JSON payload; plain decoded string was already checked above.
          }
          if (hasDecodedJson) {
            assertContentFreeTelemetry(decodedJson, `${path}.bytesValue[decodedJson]`);
            assertNoOtlpContentOrSecretLeaks(decodedJson, `${path}.bytesValue[decodedJson]`);
          }
        }
      }
    }
  }
}

export function assertOtlpPayloadContentFree(otlpPayload: unknown): void {
  assertContentFreeTelemetry(otlpPayload);
  assertNoOtlpContentOrSecretLeaks(otlpPayload);
}

export type BrainInferenceStage =
  | "extraction"
  | "consolidation"
  | "entailment"
  | "transcription"
  | "embedding"
  | "classification"
  | "other";

export type BrainInferenceConnector =
  | "apple_messages"
  | "whatsapp"
  | "google_messages"
  | "email"
  | "ai_capture"
  | "backfill"
  | "system";

export class BrainInferenceUnavailableError extends Error {
  readonly code: "accountless_or_unconfigured" | "network_offline";

  constructor(
    code: "accountless_or_unconfigured" | "network_offline",
    message: string,
  ) {
    super(message);
    this.name = "BrainInferenceUnavailableError";
    this.code = code;
  }
}

export class BrainInferenceHttpError extends Error {
  readonly status: number;
  readonly errorCode: string;
  readonly body: unknown;
  readonly retryAfterSeconds?: number;

  constructor(params: {
    status: number;
    errorCode: string;
    message: string;
    body?: unknown;
    retryAfterSeconds?: number;
  }) {
    super(params.message);
    this.name = "BrainInferenceHttpError";
    this.status = params.status;
    this.errorCode = params.errorCode;
    this.body = params.body;
    this.retryAfterSeconds = params.retryAfterSeconds;
  }
}

interface ZodDefLike {
  typeName?: string;
  innerType?: z.ZodTypeAny;
  schema?: z.ZodTypeAny;
  type?: z.ZodTypeAny;
  shape?: () => Record<string, z.ZodTypeAny>;
  values?: readonly string[];
  value?: unknown;
  options?: readonly z.ZodTypeAny[];
  valueType?: z.ZodTypeAny;
  checks?: Array<{ kind?: string; value?: number }>;
  defaultValue?: () => unknown;
}

export function zodSchemaToJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const def = (schema as unknown as { _def?: ZodDefLike })._def;
  if (!def || typeof def.typeName !== "string") {
    return { type: "object" };
  }

  switch (def.typeName) {
    case "ZodOptional":
    case "ZodDefault":
    case "ZodCatch":
    case "ZodReadonly":
    case "ZodBranded":
      return def.innerType ? zodSchemaToJsonSchema(def.innerType) : {};

    case "ZodEffects":
      return def.schema ? zodSchemaToJsonSchema(def.schema) : {};

    case "ZodNullable": {
      const inner = def.innerType ? zodSchemaToJsonSchema(def.innerType) : {};
      return { anyOf: [inner, { type: "null" }] };
    }

    case "ZodString":
      return { type: "string" };

    case "ZodNumber": {
      const out: Record<string, unknown> = { type: "number" };
      if (Array.isArray(def.checks)) {
        for (const chk of def.checks) {
          if (chk.kind === "int") out["type"] = "integer";
          if (chk.kind === "min" && typeof chk.value === "number") out["minimum"] = chk.value;
          if (chk.kind === "max" && typeof chk.value === "number") out["maximum"] = chk.value;
        }
      }
      return out;
    }

    case "ZodBoolean":
      return { type: "boolean" };

    case "ZodLiteral": {
      const val = def.value;
      return {
        type:
          typeof val === "number"
            ? "number"
            : typeof val === "boolean"
              ? "boolean"
              : "string",
        enum: [val],
      };
    }

    case "ZodEnum":
      return {
        type: "string",
        enum: Array.isArray(def.values) ? [...def.values] : [],
      };

    case "ZodArray":
      return {
        type: "array",
        items: def.type ? zodSchemaToJsonSchema(def.type) : {},
      };

    case "ZodObject": {
      const shape = typeof def.shape === "function" ? def.shape() : {};
      const properties: Record<string, unknown> = {};
      const required: string[] = [];
      for (const [key, fieldSchema] of Object.entries(shape)) {
        properties[key] = zodSchemaToJsonSchema(fieldSchema);
        const fieldDef = (fieldSchema as unknown as { _def?: ZodDefLike })._def;
        const isOptional =
          fieldDef?.typeName === "ZodOptional" || fieldDef?.typeName === "ZodDefault";
        if (!isOptional) {
          required.push(key);
        }
      }
      if (Object.keys(properties).length === 0) {
        return { type: "string" };
      }
      return {
        type: "object",
        properties,
        ...(required.length > 0 ? { required } : {}),
        additionalProperties: false,
      };
    }

    case "ZodRecord":
      return {
        type: "string",
      };

    case "ZodUnion":
      return {
        anyOf: Array.isArray(def.options)
          ? def.options.map((opt) => zodSchemaToJsonSchema(opt))
          : [],
      };

    default:
      return {};
  }
}

export interface BrainInferenceHttpAdapterOptions {
  getDashboardBaseUrl: () => string | undefined;
  getAuthToken: () => string | undefined;
  getVaultId: () => string;
  getBrainVersion?: () => string | undefined;
  brainVersion?: string;
  fetchImpl?: typeof fetch;
  stage?: BrainInferenceStage;
  connector?: BrainInferenceConnector;
  defaultModelProfile?: string;
  provider?: "vertex" | "openai";
  embeddingModel?: string;
  embeddingDimensions?: 768 | 1536;
  timeoutMs?: number;
  onHttpStatus?: (status: number, body: unknown) => void;
  onAuthRejected?: (status: 401 | 403, code: string) => void;
  now?: () => number;
}

export class BrainInferenceHttpAdapter implements InferencePort, EmbeddingPort {
  readonly provider: "vertex" | "openai";
  readonly model: string;
  readonly dimensions: number;

  private readonly getDashboardBaseUrl: () => string | undefined;
  private readonly getAuthToken: () => string | undefined;
  private readonly getVaultId: () => string;
  private readonly getBrainVersion?: () => string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly defaultStage: BrainInferenceStage;
  private readonly defaultConnector: BrainInferenceConnector;
  private readonly defaultModelProfile?: string;
  private readonly timeoutMs: number;
  private readonly onHttpStatus?: (status: number, body: unknown) => void;
  private readonly onAuthRejected?: (status: 401 | 403, code: string) => void;
  private readonly now: () => number;

  constructor(options: BrainInferenceHttpAdapterOptions) {
    this.getDashboardBaseUrl = options.getDashboardBaseUrl;
    this.getAuthToken = options.getAuthToken;
    this.getVaultId = options.getVaultId;
    this.getBrainVersion =
      options.getBrainVersion ??
      (options.brainVersion !== undefined ? () => options.brainVersion : undefined);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.defaultStage = options.stage ?? "extraction";
    this.defaultConnector = options.connector ?? "system";
    this.defaultModelProfile = options.defaultModelProfile;
    this.provider = options.provider ?? "vertex";
    this.model = options.embeddingModel ?? "text-embedding-004";
    this.dimensions = options.embeddingDimensions ?? 768;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.onHttpStatus = options.onHttpStatus;
    this.onAuthRejected = options.onAuthRejected;
    this.now = options.now ?? (() => Date.now());
  }

  isConfigured(): boolean {
    const base = this.getDashboardBaseUrl()?.trim();
    const token = this.getAuthToken()?.trim();
    return Boolean(base && token);
  }

  private buildHeaders(
    authToken: string,
    extra: Record<string, string> = {},
  ): Record<string, string> {
    const brainVersion = this.getBrainVersion?.()?.trim();
    return {
      Authorization: `Bearer ${authToken}`,
      ...(brainVersion ? { "x-mnevie-brain-version": brainVersion } : {}),
      ...extra,
    };
  }

  private requireAuth(): { baseUrl: string; authToken: string; vaultId: string } {
    const rawBase = this.getDashboardBaseUrl()?.trim();
    const authToken = this.getAuthToken()?.trim();
    if (!rawBase || !authToken) {
      throw new BrainInferenceUnavailableError(
        "accountless_or_unconfigured",
        "Cloud inference proxy requires an authenticated dashboard session.",
      );
    }
    return {
      baseUrl: rawBase.replace(/\/+$/, ""),
      authToken,
      vaultId: this.getVaultId() || "default-vault",
    };
  }

  private async postJson<TResponse>(
    apiPath: string,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<TResponse> {
    const { baseUrl, authToken } = this.requireAuth();
    const mergedSignal = combineSignals(signal, this.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(`${baseUrl}${apiPath}`, {
        method: "POST",
        headers: this.buildHeaders(authToken, {
          "Content-Type": "application/json",
        }),
        body: JSON.stringify(payload),
        signal: mergedSignal,
      });
    } catch (err) {
      if (err instanceof BrainInferenceUnavailableError || err instanceof BrainInferenceHttpError) {
        throw err;
      }
      throw new BrainInferenceUnavailableError(
        "network_offline",
        err instanceof Error ? err.message : "Network error calling Mnevie brain proxy",
      );
    }

    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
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
          : `Brain proxy request failed (${res.status})`;
      const retryAfter =
        typeof body?.["retryAfterSeconds"] === "number"
          ? body["retryAfterSeconds"]
          : undefined;
      throw new BrainInferenceHttpError({
        status: res.status,
        errorCode,
        message,
        body,
        retryAfterSeconds: retryAfter,
      });
    }

    return body as TResponse;
  }

  async ping(): Promise<boolean> {
    return this.isConfigured();
  }

  async generateStructured<T>(
    request: GenerateStructuredRequest<T>,
  ): Promise<InferenceResponse<T>> {
    const { vaultId } = this.requireAuth();
    const requestId = randomUUID();
    const body = await this.postJson<{
      data?: unknown;
      usage: InferenceUsage;
    }>(
      "/api/mobile/brain/inference",
      {
        vaultId,
        jobId: `job_${requestId}`,
        requestId,
        stage: this.defaultStage,
        connector: this.defaultConnector,
        isRetry: false,
        attemptNumber: 1,
        kind: "structured",
        ...(request.modelProfile ?? this.defaultModelProfile
          ? { modelProfile: request.modelProfile ?? this.defaultModelProfile }
          : {}),
        ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        messages: request.messages.map((m) => ({
          role: m.role,
          content: m.content,
          ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
        })),
        jsonSchema: zodSchemaToJsonSchema(request.schema),
      },
      request.signal,
    );

    const parsedData = request.schema.parse(body?.data);
    const usage = InferenceUsageSchema.parse(body?.usage);
    return {
      data: parsedData,
      usage,
    };
  }

  async runAgentTurn(request: AgentTurnRequest): Promise<InferenceAgentTurnResponse> {
    const { vaultId } = this.requireAuth();
    const requestId = randomUUID();
    const body = await this.postJson<{
      text?: string;
      toolCalls?: Array<{ callId: string; toolName: string; arguments: Record<string, unknown> }>;
      finishReason?: "stop" | "tool_calls" | "length" | "error";
      structuredPlanningError?: string;
      toolCallRejection?: string;
      usage: InferenceUsage;
    }>(
      "/api/mobile/brain/inference",
      {
        vaultId,
        jobId: `job_${requestId}`,
        requestId,
        stage: this.defaultStage,
        connector: this.defaultConnector,
        isRetry: false,
        attemptNumber: 1,
        kind: "agent_turn",
        ...(request.modelProfile ?? this.defaultModelProfile
          ? { modelProfile: request.modelProfile ?? this.defaultModelProfile }
          : {}),
        ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        ...(request.structuredPlanning !== undefined
          ? { structuredPlanning: request.structuredPlanning }
          : {}),
        messages: request.messages.map((m) => ({
          role: m.role,
          content: m.content,
          ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
          ...(m.name ? { name: m.name } : {}),
          ...(m.toolCalls && m.toolCalls.length > 0 ? { toolCalls: m.toolCalls } : {}),
        })),
        ...(request.tools && request.tools.length > 0
          ? {
              tools: request.tools.map((t) => ({
                name: t.name,
                description: t.description,
                parametersJsonSchema: t.parametersJsonSchema,
              })),
            }
          : {}),
      },
      request.signal,
    );

    return {
      ...(typeof body?.text === "string" ? { text: body.text } : {}),
      toolCalls: Array.isArray(body?.toolCalls) ? body.toolCalls : [],
      finishReason: body?.finishReason ?? "stop",
      ...(typeof body?.structuredPlanningError === "string"
        ? { structuredPlanningError: body.structuredPlanningError }
        : {}),
      ...(typeof body?.toolCallRejection === "string"
        ? { toolCallRejection: body.toolCallRejection }
        : {}),
      usage: InferenceUsageSchema.parse(body?.usage),
    };
  }

  async evaluateEntailment(request: EntailmentRequest): Promise<InferenceEntailmentResult> {
    const { vaultId } = this.requireAuth();
    const requestId = randomUUID();
    const body = await this.postJson<{
      entailment?: {
        verdict: "entailed" | "contradicted" | "neutral";
        confidence: number;
        reason: string;
      };
      usage: InferenceUsage;
    }>(
      "/api/mobile/brain/inference",
      {
        vaultId,
        jobId: `job_${requestId}`,
        requestId,
        stage: "entailment",
        connector: this.defaultConnector,
        isRetry: false,
        attemptNumber: 1,
        kind: "entailment",
        ...(this.defaultModelProfile ? { modelProfile: this.defaultModelProfile } : {}),
        sourceText: request.sourceText,
        claim: request.claim,
        ...(request.applicationDefaults
          ? { applicationDefaults: request.applicationDefaults }
          : {}),
      },
      request.signal,
    );

    if (!body?.entailment) {
      throw new BrainInferenceHttpError({
        status: 502,
        errorCode: "invalid_entailment_response",
        message: "Brain proxy entailment response missing entailment object",
        body,
      });
    }

    return {
      verdict: body.entailment.verdict,
      confidence: body.entailment.confidence,
      reason: body.entailment.reason,
      usage: InferenceUsageSchema.parse(body.usage),
    };
  }

  async transcribeAudio(request: TranscribeAudioRequest): Promise<TranscribeAudioResponse> {
    const { vaultId } = this.requireAuth();
    const requestId = randomUUID();
    const body = await this.postJson<{
      text?: string;
      usage: InferenceUsage;
    }>(
      "/api/mobile/brain/transcribe",
      {
        vaultId,
        jobId: `job_${requestId}`,
        requestId,
        stage: "transcription",
        connector: this.defaultConnector,
        isRetry: false,
        attemptNumber: 1,
        mimeType: request.mimeType,
        audioBase64: Buffer.from(request.bytes).toString("base64"),
        ...(request.languageHint ? { languageHint: request.languageHint } : {}),
      },
      request.signal,
    );

    return {
      text: typeof body?.text === "string" ? body.text : "",
      usage: InferenceUsageSchema.parse(body?.usage),
    };
  }

  async embedQuery(text: string, signal?: AbortSignal): Promise<Float32Array> {
    const [vec] = await this.embedInternal([text], "RETRIEVAL_QUERY", signal);
    return vec ?? new Float32Array(this.dimensions);
  }

  async embedBatch(texts: readonly string[], signal?: AbortSignal): Promise<Float32Array[]> {
    if (texts.length === 0) {
      return [];
    }
    const MAX_EMBEDDING_BATCH_SIZE = 64;
    if (texts.length <= MAX_EMBEDDING_BATCH_SIZE) {
      return this.embedInternal([...texts], "RETRIEVAL_DOCUMENT", signal);
    }
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += MAX_EMBEDDING_BATCH_SIZE) {
      const chunk = texts.slice(i, i + MAX_EMBEDDING_BATCH_SIZE);
      const vectors = await this.embedInternal(chunk, "RETRIEVAL_DOCUMENT", signal);
      out.push(...vectors);
    }
    return out;
  }

  private async embedInternal(
    texts: string[],
    taskType: "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY" | "SEMANTIC_SIMILARITY",
    signal?: AbortSignal,
  ): Promise<Float32Array[]> {
    const { vaultId } = this.requireAuth();
    const requestId = randomUUID();
    const body = await this.postJson<{
      embeddings?: number[][];
    }>(
      "/api/mobile/brain/embeddings",
      {
        vaultId,
        jobId: `job_${requestId}`,
        requestId,
        stage: "embedding",
        connector: this.defaultConnector,
        isRetry: false,
        attemptNumber: 1,
        texts,
        taskType,
        dimensions: this.dimensions === 1536 ? 1536 : 768,
      },
      signal,
    );

    const vectors = Array.isArray(body?.embeddings) ? body.embeddings : [];
    return vectors.map((v) => new Float32Array(v));
  }

  async fetchPromptBundle(req: {
    agentId: string;
    signal?: AbortSignal;
  }): Promise<SignedPromptBundle> {
    const { baseUrl, authToken } = this.requireAuth();
    const mergedSignal = combineSignals(req.signal, this.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(
        `${baseUrl}/api/mobile/brain/prompt-bundle?agentId=${encodeURIComponent(req.agentId)}`,
        {
          method: "GET",
          headers: this.buildHeaders(authToken),
          signal: mergedSignal,
        },
      );
    } catch (err) {
      throw new BrainInferenceUnavailableError(
        "network_offline",
        err instanceof Error ? err.message : "Network error fetching prompt bundle",
      );
    }

    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      this.onHttpStatus?.(res.status, body);
      throw new BrainInferenceHttpError({
        status: res.status,
        errorCode:
          typeof body?.["error"] === "string" ? body["error"] : `http_${res.status}`,
        message:
          typeof body?.["message"] === "string"
            ? body["message"]
            : `Prompt bundle request failed (${res.status})`,
        body,
      });
    }

    return SignedPromptBundleSchema.parse(body);
  }

  /**
   * Uploads a batch of strictly content-free `ShadowParityTelemetryEvent` records as
   * OTLP/HTTP JSON to `POST /api/mobile/telemetry/v1/logs`.
   * Gracefully no-ops when accountless or offline so local capture/shadow runs never fail.
   */
  async sendShadowParityLogs(
    events: readonly ShadowParityTelemetryEvent[],
    options: { signal?: AbortSignal; serviceName?: string; serviceVersion?: string } = {},
  ): Promise<{ sent: boolean; count: number }> {
    if (events.length === 0) {
      return { sent: false, count: 0 };
    }
    const rawBase = this.getDashboardBaseUrl()?.trim();
    const authToken = this.getAuthToken()?.trim();
    if (!rawBase || !authToken) {
      return { sent: false, count: 0 };
    }

    const validatedEvents = events.map((ev) => {
      const parsed = ShadowParityTelemetryEventSchema.parse(ev);
      assertContentFreeTelemetry(parsed);
      return parsed;
    });

    const nowNs = String(BigInt(Math.trunc(this.now())) * 1_000_000n);
    const otlpBody = {
      resourceLogs: [
        {
          resource: {
            attributes: [
              {
                key: "service.name",
                value: { stringValue: options.serviceName ?? "mnevie-desktop-brain" },
              },
              ...(options.serviceVersion
                ? [
                    {
                      key: "service.version",
                      value: { stringValue: options.serviceVersion },
                    },
                  ]
                : []),
            ],
          },
          scopeLogs: [
            {
              scope: { name: "mnevie.brain.shadow_parity" },
              logRecords: validatedEvents.map((ev) => ({
                timeUnixNano: ev.timestamp
                  ? String(BigInt(Math.trunc(Date.parse(ev.timestamp))) * 1_000_000n)
                  : nowNs,
                severityText: "INFO",
                body: { stringValue: ev.eventKind },
                attributes: [
                  { key: "mnevie.brain.event_kind", value: { stringValue: ev.eventKind } },
                  {
                    key: "mnevie.brain.authority_mode",
                    value: { stringValue: ev.brainAuthorityMode },
                  },
                  { key: "mnevie.brain.shadow_mode", value: { boolValue: ev.shadowMode } },
                  {
                    key: "mnevie.brain.channel_profile",
                    value: { stringValue: ev.channelProfile },
                  },
                  { key: "mnevie.brain.is_backfill", value: { boolValue: ev.isBackfill } },
                  {
                    key: "mnevie.brain.local_action_count",
                    value: { intValue: String(ev.localActionCount) },
                  },
                  {
                    key: "mnevie.brain.local_clarification_count",
                    value: { intValue: String(ev.localClarificationCount) },
                  },
                  {
                    key: "mnevie.brain.local_memory_candidate_count",
                    value: { intValue: String(ev.localMemoryCandidateCount) },
                  },
                  {
                    key: "mnevie.brain.local_contact_enrichment_count",
                    value: { intValue: String(ev.localContactEnrichmentCount) },
                  },
                  { key: "mnevie.brain.outcome_code", value: { stringValue: ev.outcomeCode } },
                  { key: "mnevie.brain.duration_ms", value: { doubleValue: ev.durationMs } },
                  {
                    key: "mnevie.brain.prompt_bundle_version",
                    value: { stringValue: ev.promptBundleVersion },
                  },
                  {
                    key: "mnevie.brain.model_profile",
                    value: { stringValue: ev.modelProfile },
                  },
                  ...(ev.runId
                    ? [{ key: "mnevie.brain.run_id", value: { stringValue: ev.runId } }]
                    : []),
                  ...(ev.bufferId
                    ? [{ key: "mnevie.brain.buffer_id", value: { stringValue: ev.bufferId } }]
                    : []),
                  ...(ev.bufferRevision !== undefined
                    ? [
                        {
                          key: "mnevie.brain.buffer_revision",
                          value: { intValue: String(ev.bufferRevision) },
                        },
                      ]
                    : []),
                ],
              })),
            },
          ],
        },
      ],
    };

    // Final defense-in-depth check on the full OTLP JSON payload before egress
    assertOtlpPayloadContentFree(otlpBody);

    const baseUrl = rawBase.replace(/\/+$/, "");
    try {
      const res = await this.fetchImpl(`${baseUrl}/api/mobile/telemetry/v1/logs`, {
        method: "POST",
        headers: this.buildHeaders(authToken, {
          "Content-Type": "application/json",
        }),
        body: JSON.stringify(otlpBody),
        signal: combineSignals(options.signal, 10_000),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        this.onHttpStatus?.(res.status, errBody);
        return { sent: false, count: 0 };
      }
      return { sent: true, count: validatedEvents.length };
    } catch {
      return { sent: false, count: 0 };
    }
  }
}

function combineSignals(
  externalSignal?: AbortSignal,
  timeoutMs = 60_000,
): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) {
    return timeoutSignal;
  }
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([externalSignal, timeoutSignal]);
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (externalSignal.aborted || timeoutSignal.aborted) {
    controller.abort();
    return controller.signal;
  }
  externalSignal.addEventListener("abort", abort, { once: true });
  timeoutSignal.addEventListener("abort", abort, { once: true });
  return controller.signal;
}
