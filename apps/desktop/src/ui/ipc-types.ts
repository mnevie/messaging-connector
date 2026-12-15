import type {
  ConnectorActionResult,
  ConnectorDirection,
  ConnectorPluginManifest,
  ConnectorSnapshot,
  IncomingFilterState,
  PlatformKind,
  RouteStatusView,
} from "@mnevie/connector-core/ui";
import type { SanitizedDiagnosticsSnapshot } from "@mnevie/connector-kit/diagnostics";
import type { UpdaterStatusEvent } from "@mnevie/connector-kit/platform";
export type BrainPauseMode = "active" | "paused_processing" | "paused_all";

export type BrokerConnectionStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "offline"
  | "forced_update_required";

export type LeaseMachineState =
  | "accountless_local"
  | "online_lease_held"
  | "offline_lease_unverified"
  | "confirmed_another_holder"
  | "paused_by_user"
  | "forced_update_required";

export interface EmailDailyQuotaStatus {
  used: number;
  limit: number;
  warning: boolean;
  exceeded: boolean;
}

export interface ShadowParityDiagnosticsView {
  shadowMode: boolean;
  shadowParityEnabled: boolean;
  authorityMode: "cloud_legacy" | "desktop_primary";
  liveCloudWriter: "outgoing-mnevie";
  suppressesLiveCloudWriter: boolean;
  localActionRuns?: number;
  localShadowMutations?: number;
  localMemoryExtractions?: number;
  telemetryEmittedCount?: number;
  lastShadowRunAtIso?: string | null;
}

export interface BrainRuntimeUiStatus {
  connectionStatus: BrokerConnectionStatus;
  reconnectAttempt: number;
  leaseState: LeaseMachineState;
  holderDeviceLabel: string | null;
  pauseMode: BrainPauseMode;
  authorityMode?: "cloud_legacy" | "desktop_primary";
  legacyCloudUploadsPaused?: boolean;
  lowDiskSpace: boolean;
  freeDiskBytes: number | null;
  schedulerThrottled: boolean;
  onBattery: boolean;
  systemWarningMessage: string | null;
  forcedUpdate: {
    minSupportedVersion: string;
    reason: string;
    upgradeUrl?: string;
  } | null;
  lastProcessedAtIso: string | null;
  liveQueued: number;
  backfillQueued: number;
  emailQuota: EmailDailyQuotaStatus | null;
  shadowParity?: ShadowParityDiagnosticsView;
  ocrAvailable?: boolean;
  ocrUnavailableReason?: string | null;
}

export type DesktopNavView =
  | { kind: "overview" }
  | { kind: "memory-explorer" }
  | { kind: "connector"; direction: ConnectorDirection; id: string }
  | { kind: "filters"; id: string }
  | { kind: "add-destination" }
  | { kind: "email-forwarding" }
  | { kind: "vault" }
  | { kind: "settings" }
  | { kind: "diagnostics" };

export type MemoryExplorerScope =
  | "timeline"
  | "people"
  | "places"
  | "facts"
  | "preferences"
  | "routines"
  | "decisions"
  | "goals"
  | "links"
  | "evidence";

export type MemoryExplorerKnowledgeKind =
  | "goal"
  | "constraint"
  | "alternative"
  | "decision"
  | "rationale"
  | "outcome"
  | "commitment"
  | "open_question";

export type MemoryExplorerKnowledgeStatus =
  | "active"
  | "superseded"
  | "resolved"
  | "completed"
  | "abandoned"
  | "retracted";

export type MemoryExplorerLinkMemoryKind =
  | "episode"
  | "fact"
  | "preference"
  | "routine"
  | "summary"
  | "evidence"
  | MemoryExplorerKnowledgeKind;

export type MemoryExplorerOrganizerItemType =
  | "task"
  | "subtask"
  | "event"
  | "list"
  | "list_item"
  | "reminder";

export type MemoryExplorerLinkRole =
  | "research"
  | "origin"
  | "decision_context"
  | "constraint"
  | "outcome";

export interface MemoryExplorerOrganizerLinkView {
  linkId: string;
  memoryKind: MemoryExplorerLinkMemoryKind;
  memoryId: string;
  memoryTitle?: string | null;
  organizerItemType: MemoryExplorerOrganizerItemType;
  organizerItemId: string;
  organizerItemTitle: string | null;
  linkRole: MemoryExplorerLinkRole;
  createdBy: "user" | "pipeline" | "mobile_capture";
  createdAt: string;
  updatedAt: string;
}

export interface MemoryExplorerKnowledgeEntryView {
  id: string;
  kind: MemoryExplorerKnowledgeKind;
  title: string;
  content: string;
  subjectId: string;
  subjectLabel: string;
  status: MemoryExplorerKnowledgeStatus;
  effectiveFrom: string | null;
  effectiveUntil: string | null;
  authoredBy: string | null;
  confirmedByUser: boolean;
  confirmedAt: string | null;
  supersededById: string | null;
  supersedesId: string | null;
  decisionId: string | null;
  confidence: number;
  participantIds: string[];
  participantLabels: string[];
  evidenceIds: string[];
  metadata: Record<string, unknown>;
  organizerLinks: MemoryExplorerOrganizerLinkView[];
  createdAt: string;
  updatedAt: string;
}

export interface MemoryExplorerDecisionTraceView {
  decisionId: string;
  whatWasDecided: MemoryExplorerKnowledgeEntryView | null;
  why: {
    rationale: MemoryExplorerKnowledgeEntryView[];
    constraints: MemoryExplorerKnowledgeEntryView[];
    alternatives: MemoryExplorerKnowledgeEntryView[];
  };
  outcomes: MemoryExplorerKnowledgeEntryView[];
  whatReplacedIt: {
    replaces: MemoryExplorerKnowledgeEntryView[];
    replacedBy: MemoryExplorerKnowledgeEntryView[];
    chain: MemoryExplorerKnowledgeEntryView[];
  };
  whatRemainsUndone: {
    openQuestions: MemoryExplorerKnowledgeEntryView[];
    unresolvedCommitments: MemoryExplorerKnowledgeEntryView[];
    unresolvedGoals: MemoryExplorerKnowledgeEntryView[];
  };
  linkedOrganizerItems: MemoryExplorerOrganizerLinkView[];
  evidenceIds: string[];
}

export interface MemoryExplorerRevisionView {
  revisionId: string;
  targetKind: string;
  targetId: string;
  operation:
    | "edit"
    | "merge"
    | "supersede"
    | "link"
    | "unlink"
    | "conversational_edit"
    | "confirm"
    | "forget"
    | "retract";
  beforeSnapshotJson: string;
  afterSnapshotJson: string;
  undoneAt: string | null;
  createdAt: string;
}

export type MemoryExplorerReadOnlyReason =
  | "writable"
  | "accountless_local"
  | "unleased"
  | "vault_locked"
  | "signed_out_locked"
  | "device_switch_read_only"
  | "superseded_other"
  | "pending_collision";

export interface MemoryExplorerWriteAuthority {
  isReadOnly: boolean;
  reasonCode: MemoryExplorerReadOnlyReason;
  reasonLabel: string;
  boundUserId: string | null;
  leaseMode: "unleased" | "active_self" | "superseded_other";
  vaultLocked: boolean;
  signedOutLocked: boolean;
  deviceSwitchReadOnly: boolean;
  holderDeviceLabel: string | null;
}

export interface MemoryExplorerAttachmentMeta {
  attachmentId: string;
  evidenceId: string;
  fileName: string | null;
  mimeType: string | null;
  byteSize: number;
  sha256: string;
  createdAt: string;
}

export interface MemoryExplorerEpisodeView {
  id: string;
  windowId?: string;
  title: string;
  summary: string;
  occurredAt: string;
  participantIds: string[];
  participantLabels: string[];
  evidenceIds: string[];
  organizerLinks?: MemoryExplorerOrganizerLinkView[];
  createdAt: string;
  updatedAt: string;
}

export interface MemoryExplorerSummaryView {
  id: string;
  granularity: string;
  periodKey: string;
  scopeType: string;
  personId?: string;
  title?: string;
  content: string;
  themes: string[];
  sourceEpisodeIds: string[];
  status: string;
  updatedAt: string;
}

export interface MemoryExplorerRelationshipView {
  id: string;
  personId: string;
  relationType: string;
  closenessScore: number;
  evidenceIds: string[];
  updatedAt: string;
}

export interface MemoryExplorerPersonView {
  id: string;
  displayName: string;
  emails: string[];
  phones: string[];
  relationshipLabel?: string;
  birthday?: string;
  notes?: string;
  relationships: MemoryExplorerRelationshipView[];
  factCount: number;
  updatedAt: string;
}

export interface MemoryExplorerPlaceView {
  entityId: string;
  name: string;
  relationTypes: string[];
  relatedEntityIds: string[];
  relatedEntityLabels: string[];
  evidenceIds: string[];
  factIds: string[];
  updatedAt: string;
}

export interface MemoryExplorerFactView {
  id: string;
  subjectId: string;
  subjectLabel: string;
  predicate: string;
  objectValue: string;
  confidence: number;
  evidenceIds: string[];
  status: "active" | "superseded" | "retracted";
  organizerLinks?: MemoryExplorerOrganizerLinkView[];
  createdAt: string;
  updatedAt: string;
}

export interface MemoryExplorerPreferenceView {
  id: string;
  category: string;
  key: string;
  value: string;
  explicit: boolean;
  confidence: number;
  evidenceIds: string[];
  organizerLinks?: MemoryExplorerOrganizerLinkView[];
  createdAt: string;
  updatedAt: string;
}

export interface MemoryExplorerRoutineView {
  id: string;
  title: string;
  cadence: string;
  confidence: number;
  evidenceIds: string[];
  active: boolean;
  organizerLinks?: MemoryExplorerOrganizerLinkView[];
  createdAt: string;
  updatedAt: string;
}

export interface MemoryExplorerEvidenceView {
  evidenceId: string;
  connectorId: string;
  sourceAccountId: string;
  channelId: string;
  sourceEventId: string;
  eventKind: string;
  conversationExternalId: string;
  conversationType: string;
  occurredAt: string;
  committedAt: string;
  direction: string | null;
  senderLabel: string | null;
  subject: string | null;
  text: string;
  framedText: string;
  trustLevel: "untrusted_external_evidence";
  isAiCapture: boolean;
  aiCaptureMeta: {
    captureId: string;
    clientId: string;
    clientName: string | null;
    title: string | null;
    kind: "note" | "conversation_excerpt";
    capturedAt: string;
    storedChars: number;
  } | null;
  attachments: MemoryExplorerAttachmentMeta[];
  organizerLinks?: MemoryExplorerOrganizerLinkView[];
}

export interface MemoryExplorerBrowseFilters {
  kind?:
    | MemoryExplorerKnowledgeKind
    | "fact"
    | "preference"
    | "routine"
    | "episode"
    | "summary"
    | "all";
  confirmationStatus?: "all" | "confirmed" | "unconfirmed";
  effectiveFrom?: string;
  effectiveUntil?: string;
  includeSuperseded?: boolean;
  organizerItemId?: string;
  organizerItemType?: MemoryExplorerOrganizerItemType;
  status?: MemoryExplorerKnowledgeStatus | "all";
}

export interface MemoryExplorerBrowseInput {
  scope: MemoryExplorerScope;
  limit?: number;
  filters?: MemoryExplorerBrowseFilters;
}

export interface MemoryExplorerBrowseResult {
  scope: MemoryExplorerScope;
  authority: MemoryExplorerWriteAuthority;
  episodes: MemoryExplorerEpisodeView[];
  summaries: MemoryExplorerSummaryView[];
  people: MemoryExplorerPersonView[];
  places: MemoryExplorerPlaceView[];
  facts: MemoryExplorerFactView[];
  preferences: MemoryExplorerPreferenceView[];
  routines: MemoryExplorerRoutineView[];
  evidence: MemoryExplorerEvidenceView[];
  knowledgeEntries?: MemoryExplorerKnowledgeEntryView[];
  links?: MemoryExplorerOrganizerLinkView[];
  revisions?: MemoryExplorerRevisionView[];
  decisionTraces?: MemoryExplorerDecisionTraceView[];
}

export interface MemoryExplorerSearchInput {
  query: string;
  scope?: MemoryExplorerScope | "all";
  limit?: number;
  filters?: MemoryExplorerBrowseFilters;
}

export interface MemoryExplorerSearchHitView {
  docId: string;
  kind:
    | "evidence"
    | "episode"
    | "fact"
    | "preference"
    | "routine"
    | "person"
    | "summary"
    | MemoryExplorerKnowledgeKind;
  score: number;
  snippet: string;
  framedSnippet?: string;
  trustLevel: "canonical_memory" | "untrusted_external_evidence";
  isUntrustedSource: boolean;
  matchedBy: Array<"lexical" | "vector">;
  provenanceIds: string[];
  entityIds: string[];
  occurredAt?: string;
}

export interface MemoryExplorerSearchResult {
  query: string;
  scope: MemoryExplorerScope | "all";
  authority: MemoryExplorerWriteAuthority;
  searchMode: "hybrid" | "fts_only_fallback";
  embeddingsDegradedReason?: string;
  lexicalCount: number;
  vectorCount: number;
  excludedTombstoneCount: number;
  hits: MemoryExplorerSearchHitView[];
}

export interface MemoryExplorerProvenanceInput {
  targetKind:
    | "episode"
    | "fact"
    | "preference"
    | "routine"
    | "relationship"
    | "evidence"
    | "search_hit"
    | "knowledge_entry"
    | MemoryExplorerKnowledgeKind;
  targetId: string;
  evidenceIds?: string[];
}

export interface MemoryExplorerProvenanceResult {
  targetKind: MemoryExplorerProvenanceInput["targetKind"];
  targetId: string;
  authority: MemoryExplorerWriteAuthority;
  evidenceIds: string[];
  evidence: MemoryExplorerEvidenceView[];
}

export interface MemoryExplorerEditPatch {
  title?: string;
  content?: string;
  summary?: string;
  themes?: string[];
  occurredAt?: string;
  subjectId?: string;
  predicate?: string;
  objectValue?: string;
  category?: string;
  key?: string;
  value?: string;
  explicit?: boolean;
  cadence?: string;
  active?: boolean;
  confidence?: number;
  status?: MemoryExplorerKnowledgeStatus;
  effectiveFrom?: string | null;
  effectiveUntil?: string | null;
  authoredBy?: string | null;
  confirmedByUser?: boolean;
  supersededById?: string | null;
  supersedesId?: string | null;
  decisionId?: string | null;
}

export type MemoryExplorerEditableTargetKind =
  | "fact"
  | "preference"
  | "routine"
  | "episode"
  | "knowledge_entry"
  | MemoryExplorerKnowledgeKind;

export type MemoryExplorerMutateInput =
  | {
      action: "edit";
      targetKind: MemoryExplorerEditableTargetKind;
      targetId: string;
      patch: MemoryExplorerEditPatch;
    }
  | {
      action: "mark_incorrect" | "mark_no_longer_true" | "forget";
      targetKind: MemoryExplorerEditableTargetKind | "relationship";
      targetId: string;
      claimText?: string;
    }
  | {
      action: "delete_source";
      targetKind?: "evidence";
      targetId: string;
      evidenceId?: string;
    }
  | {
      action: "confirm";
      targetKind: "knowledge_entry" | MemoryExplorerKnowledgeKind;
      targetId: string;
      confirmed?: boolean;
    }
  | {
      action: "merge";
      targetKind: MemoryExplorerEditableTargetKind;
      primaryId: string;
      secondaryId: string;
      targetId?: string;
    }
  | {
      action: "link_organizer_item";
      memoryKind: MemoryExplorerLinkMemoryKind;
      memoryId: string;
      organizerItemType: MemoryExplorerOrganizerItemType;
      organizerItemId: string;
      organizerItemTitle?: string | null;
      linkRole?: MemoryExplorerLinkRole;
      createdBy?: "user" | "pipeline" | "mobile_capture";
      targetId?: string;
    }
  | {
      action: "unlink_organizer_item";
      linkId?: string;
      memoryKind?: MemoryExplorerLinkMemoryKind;
      memoryId?: string;
      organizerItemType?: MemoryExplorerOrganizerItemType;
      organizerItemId?: string;
      targetId: string;
    }
  | {
      action: "retarget_organizer_link";
      linkId: string;
      organizerItemType: MemoryExplorerOrganizerItemType;
      organizerItemId: string;
      organizerItemTitle?: string | null;
      linkRole?: MemoryExplorerLinkRole;
      targetId?: string;
    }
  | {
      action: "conversational_edit";
      targetKind: MemoryExplorerEditableTargetKind;
      targetId: string;
      instruction: string;
      confirmed?: boolean;
      proposedPatch?: MemoryExplorerEditPatch;
      proposedOperation?: "edit" | "supersede" | "retract" | "confirm";
    }
  | {
      action: "undo_revision";
      revisionId?: string;
      targetId?: string;
    }
  | {
      action: "get_decision_trace";
      decisionId: string;
      targetId?: string;
    };

export interface MemoryExplorerConversationalPreview {
  requiresConfirmation: true;
  targetKind: MemoryExplorerEditableTargetKind;
  targetId: string;
  operation: "edit" | "supersede" | "retract" | "confirm";
  explanation: string;
  confidence: number;
  beforeSummary: string;
  afterSummary: string;
  proposedPatch: MemoryExplorerEditPatch;
}

export interface MemoryExplorerMutateResult {
  action: MemoryExplorerMutateInput["action"];
  targetId: string;
  authority: MemoryExplorerWriteAuthority;
  tombstoneId?: string;
  revisionId?: string;
  undoneRevisionId?: string;
  mergedPrimaryId?: string;
  mergedSecondaryId?: string;
  link?: MemoryExplorerOrganizerLinkView;
  conversationalPreview?: MemoryExplorerConversationalPreview;
  decisionTrace?: MemoryExplorerDecisionTraceView;
  deletedEvidenceIds?: string[];
  deletedDerivedIds?: string[];
  removedSearchDocIds?: string[];
  regeneratedSummaryIds?: string[];
  retractedSummaryIds?: string[];
  profileSyncTriggered?: boolean;
}

export interface DesktopEvalParticipationUiState {
  vaultId: string;
  userId: string | null;
  accountMode: "accountless" | "signed_in";
  explicitUserChoice: boolean | null;
  inheritedDefault: false;
  effectiveOptIn: boolean;
  blockedReason: "accountless_mode_forbidden" | "eval_consent_not_granted" | null;
  policyVersion: string;
  cohortAllowed: boolean;
  retentionDays: number;
  retentionExplanation: string;
  redactionExplanation: string;
  deletionProcedure: string;
  lastSyncedAtIso: string | null;
  lastSyncError: string | null;
  pendingUploadCount: number;
}

export interface EvalParticipationActionResult {
  ok: boolean;
  data?: DesktopEvalParticipationUiState;
  reason?: "accountless_mode_forbidden" | "cloud_sync_failed";
  errorCode?: string;
  errorMessage?: string;
}

export interface MemoryExplorerActionResult<T = unknown> {
  ok: boolean;
  data?: T;
  errorCode?: string;
  errorMessage?: string;
}

export interface EmailForwardingQuotaMeter {
  used: number;
  limit: number;
  remaining: number;
  warning: boolean;
  exceeded: boolean;
}

export interface EmailForwardingQuarantineSummary {
  id: string;
  senderEmail: string;
  reason: string;
  subjectPreview: string | null;
  dismissedAt: string | null;
  expiresAt: string;
  createdAt: string;
}

export interface EmailForwardingAddressView {
  id: string;
  forwardingAddress: string;
  status: "active" | "paused" | "disabled";
  excludedSenders: string[];
  dailyCap: number;
  processedCountToday: number;
  processedCountDate: string | null;
  resendRetentionAcceptedAt: string | null;
  lastEmailReceivedAt: string | null;
  rotatedAt: string | null;
}

export interface EmailForwardingUiState {
  signedIn: boolean;
  offline: boolean;
  enabled: boolean;
  paused: boolean;
  resendRetentionAcceptedAt: string | null;
  forwardingAddress: EmailForwardingAddressView | null;
  verifiedAccountEmail: string | null;
  excludedSenders: string[];
  dailyCap: number;
  quotaMeter: EmailForwardingQuotaMeter;
  quarantineCount: number;
  quarantineRecords: EmailForwardingQuarantineSummary[];
  error?: string | null;
}

export interface EmailForwardingEnableInput {
  resendRetentionAccepted: boolean;
}

export interface EmailForwardingUpdateInput {
  status?: "active" | "paused" | "disabled";
  excludedSenders?: string[];
}

export interface EmailForwardingActionResult {
  ok: boolean;
  data?: EmailForwardingUiState;
  errorCode?: string;
  errorMessage?: string;
}

export const DESKTOP_APP_CAPABILITIES = [
  "read_memories",
  "read_original_evidence",
  "contribute_memory",
  "read_organizer",
  "manage_organizer",
  "access_shared_spaces",
] as const;

export type DesktopAppCapability = (typeof DESKTOP_APP_CAPABILITIES)[number];

export interface LocalAiAppGrantView {
  clientId: string;
  appName: string;
  capabilities: DesktopAppCapability[];
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
  tokenPrefix?: string | null;
  tokenRotatedAt?: string | null;
  tokenRevokedAt?: string | null;
}

export interface LocalMcpEndpointUiInfo {
  running: boolean;
  host: string;
  port: number | null;
  mcpUrl: string | null;
  stdioScriptPath: string;
  nodeCommand: string;
}

export interface IssuedLocalAppTokenView {
  clientId: string;
  token: string;
  tokenPrefix: string;
  rotatedAt: string;
}

export interface CloudAiAppView {
  id: string;
  name: string | null;
  scopes: string[];
}

export interface AiPermissionsUiState {
  localApps: LocalAiAppGrantView[];
  cloudApps: CloudAiAppView[];
  cloudOffline: boolean;
  signedIn: boolean;
  cloudUpdatedAtIso: string | null;
  cloudError?: string | null;
  localMcp?: LocalMcpEndpointUiInfo;
}

export interface AiPermissionsGrantLocalInput {
  clientId: string;
  appName: string;
  capabilities: DesktopAppCapability[];
}

export interface AiPermissionsToggleLocalInput {
  clientId: string;
  appName?: string;
  capability: DesktopAppCapability;
  enabled: boolean;
}

export interface AiPermissionsActionResult {
  ok: boolean;
  data: AiPermissionsUiState;
  issuedToken?: IssuedLocalAppTokenView | null;
  errorCode?: string;
  errorMessage?: string;
}

export type VaultCollisionChoice =
  | "archive_and_create_new"
  | "merge_into_account"
  | "switch_to_cloud_device"
  | "cancel";

export interface VaultCollisionUiInfo {
  collisionKind: "accountless_with_existing_cloud_vault" | "bound_to_different_account";
  localVaultId: string;
  localBoundUserId: string | null;
  localBoundUserLabel: string | null;
  cloudActiveVaultId: string | null;
  signingInUserId: string;
  signingInUserLabel: string | null;
  allowedChoices: readonly VaultCollisionChoice[];
  message: string;
}

export interface DeviceSwitchUiInfo {
  required: boolean;
  reason: "none" | "confirmed_another_holder" | "cloud_authority_mismatch";
  readOnlyMode: boolean;
  currentHolderDeviceLabel: string | null;
  currentHolderVaultId: string | null;
  currentHolderLastActiveAtIso: string | null;
  cloudWriterGeneration: number;
  localWriterGeneration: number;
  strandedOfflineEvidenceCount: number;
  readOnlyExportAvailable: boolean;
  warningMessage: string | null;
}

export interface VaultLifecycleUiState {
  vaultId: string;
  boundUserId: string | null;
  boundUserLabel: string | null;
  hasVaultDek: boolean;
  hasInboxKeypair: boolean;
  vaultLocked: boolean;
  leaseMode: "unleased" | "active_self" | "superseded_other";
  writerGeneration: number;
  lastOrganizerEventSeq: number;
  committedEvidenceCount: number;
  archivedProfilesCount: number;
  pendingMergeUpload: boolean;
  signedOutLocked: boolean;
  pendingCollision: VaultCollisionUiInfo | null;
  deviceSwitch: DeviceSwitchUiInfo;
  lastBackupAtIso: string | null;
  lastBackupPath: string | null;
  cloudBackupSchedule?: CloudBackupScheduleView;
}

export interface VaultSignInEvaluateInput {
  userId: string;
  userLabel?: string;
  cloudActiveVaultId: string | null;
  cloudWriterGeneration?: number;
}

export interface VaultSignOutInput {
  localVaultDisposition: "lock_and_keep" | "wipe_local_copy";
  confirmWipeLocalCopy?: boolean;
}

export interface VaultAccountDeletionInput {
  confirmAccountDeletion: boolean;
  confirmationPhrase: string;
}

export interface VaultDeviceSwitchEvaluateInput {
  leaseStatus: "unleased" | "active_self" | "superseded_other";
  cloudActiveVaultId: string | null;
  cloudWriterGeneration: number;
  currentHolderDeviceLabel?: string | null;
  currentHolderLastActiveAtIso?: string | null;
  strandedOfflineEvidenceCount: number;
}

export interface VaultBackupExportInput {
  destPath: string;
  password: string;
}

export interface VaultBackupInspectInput {
  archivePath: string;
  password: string;
}

export interface VaultBackupRestoreInput {
  archivePath: string;
  password: string;
  confirmPointInTimeOverwrite: boolean;
}

export interface VaultBackupInspectionView {
  archivePath: string;
  vaultId: string;
  schemaVersion: number;
  archiveFormatVersion: number;
  evidenceCount: number;
  includesInboxPrivateKey: boolean;
  hasInboxPrivateKeyPem: boolean;
  hasInboxPublicKeyPem: boolean;
  lastOrganizerEventSeq: number;
  createdAt: string;
  pointInTimeWarning: string;
}

export interface VaultOpenExportInput {
  outputDir: string;
  includeAttachments?: boolean;
}

export interface VaultOpenExportResultView {
  ok: true;
  outputDir: string;
  manifestPath: string;
  readmePath: string;
  schemaPath: string;
  verifiedFileCount: number;
  createdAt: string;
  counts: {
    evidence: number;
    attachments: number;
    episodes: number;
    facts: number;
    preferences: number;
    routines: number;
    people: number;
    relationships: number;
    summaries: number;
    tombstones: number;
    checkpoints: number;
    calendarEvents: number;
    knowledgeEntries?: number;
    memoryOrganizerLinks?: number;
    memoryRevisions?: number;
    compactionCheckpoints?: number;
  };
}

export interface CloudBackupVersionView {
  backupId: string;
  vaultId: string;
  deviceId: string;
  parentBackupId: string | null;
  sequenceNumber: number;
  isIncremental: boolean;
  status: "uploading" | "verified" | "superseded" | "deleted";
  backupWatermarkSeq: number;
  payloadSha256: string;
  payloadByteLength: number;
  totalVaultBytes: number;
  evidenceCount: number;
  attachmentCount: number;
  createdAt: string;
  verifiedAt: string | null;
}

export interface CloudBackupHealthView {
  healthStatus: "healthy" | "stale" | "missing";
  lastVerifiedAt: string | null;
  latestSequenceNumber: number;
  latestBackupWatermarkSeq: number;
  totalStoredBytes: number;
  versionCount: number;
  lastBackupId: string | null;
}

export interface CloudBackupScheduleView {
  enabled: boolean;
  intervalMs: number;
  lastScheduledRunAt: string | null;
  nextScheduledRunAt: string | null;
  lastError: string | null;
  hasStoredPassword?: boolean;
}

export interface CloudBackupListResultView {
  backups: CloudBackupVersionView[];
  health: CloudBackupHealthView;
  schedule: CloudBackupScheduleView;
}

export interface CloudBackupRunInput {
  password: string;
}

export interface CloudBackupRotatePasswordInput {
  oldPassword: string;
  newPassword: string;
}

export interface CloudBackupRestoreInput {
  backupId: string;
  password: string;
  confirmPointInTimeOverwrite: boolean;
}

export interface CloudBackupDownloadInput {
  backupId: string;
  destPath: string;
}

export interface CloudBackupScheduleInput {
  enabled: boolean;
  intervalMs?: number;
  /** Optional backup password to store encrypted in OS secret store when enabling scheduled backups. */
  password?: string;
  /** When true, deletes any locally stored auto-backup password from OS secret store. */
  clearStoredPassword?: boolean;
}

export interface VaultLifecycleActionResult<T = unknown> {
  ok: boolean;
  state: AppUiState;
  data?: T;
  errorCode?: string;
  errorMessage?: string;
}

export type BrainMigrationStatusKind =
  | "not_started"
  | "paused"
  | "exported"
  | "restoring"
  | "activated"
  | "aborted"
  | "failed";

export type BrainLegacyDataStateKind = "retained" | "purge_in_progress" | "purged";

export type BrainMigrationStepKind =
  | "idle"
  | "pausing"
  | "exporting"
  | "restoring"
  | "activating"
  | "aborting"
  | "purging";

export interface LegacyMigrationCountsView {
  evidence: number;
  conversationBuffers: number;
  episodes: number;
  facts: number;
  preferences: number;
  routines: number;
  people: number;
  relationships: number;
  summaries: number;
  tombstones: number;
  ignoredContexts: number;
}

export interface BrainMigrationStatusView {
  migrationId: string | null;
  status: BrainMigrationStatusKind;
  brainAuthorityMode: "cloud_legacy" | "desktop_primary";
  legacyDataState: BrainLegacyDataStateKind;
  targetDeviceId: string | null;
  targetVaultId: string | null;
  snapshotSha256: string | null;
  snapshotCounts: LegacyMigrationCountsView | null;
  verifiedCounts: LegacyMigrationCountsView | null;
  exportWatermarkAt: string | null;
  pausedAt: string | null;
  exportedAt: string | null;
  verifiedAt: string | null;
  activatedAt: string | null;
  abortedAt: string | null;
  legacyPurgedAt: string | null;
  lastErrorCode: string | null;
}

export interface BrainAvailabilitySummaryView {
  userId: string;
  timeZone: string;
  activeHoursWindow: {
    startHourLocal: number;
    endHourLocal: number;
  };
  windowDays: number;
  activeHourSamples: number;
  activeHourOnlineSamples: number;
  activeHourOnlinePercent: number | null;
  totalSamples: number;
  totalOnlineSamples: number;
  missedRemoteMemoryRequests: number;
  missedByReason: {
    desktop_offline: number;
    remote_gateway_pending: number;
    desktop_timeout: number;
  };
  desktopOnlineNow: boolean;
  lastConnectedAt: string | null;
  brainAuthorityMode: "cloud_legacy" | "desktop_primary";
}

export interface BrainMigrationUiState {
  signedIn: boolean;
  offline: boolean;
  inProgress: boolean;
  currentStep: BrainMigrationStepKind;
  migration: BrainMigrationStatusView | null;
  availability: BrainAvailabilitySummaryView | null;
  lastErrorCode?: string | null;
  lastErrorMessage?: string | null;
}

export interface BrainLegacyDataPurgeInput {
  confirmDeleteLegacyCloudData: boolean;
  confirmationPhrase: string;
}

export interface BrainMigrationActionResult<T = unknown> {
  ok: boolean;
  data: BrainMigrationUiState;
  payload?: T;
  errorCode?: string;
  errorMessage?: string;
}

export interface DestinationCatalogItem {
  id: string;
  package: string;
  displayName: string;
  subtitle: string;
  platforms: readonly PlatformKind[];
  available: boolean;
  unavailableReason: string | null;
  configSchema: Record<string, unknown>;
  defaultConfig: Record<string, unknown>;
  currentConfig: Record<string, unknown>;
}

export interface AddDestinationInput {
  id: string;
  config?: Record<string, unknown>;
}

export interface AddDestinationResult {
  ok: boolean;
  state: AppUiState;
  errorCode?: string;
  errorMessage?: string;
}

export type DesktopDiagnosticsScope = string;

export interface ConnectorSlotState {
  manifest: ConnectorPluginManifest;
  enabled: boolean;
  available: boolean;
  unavailableReason: string | null;
  snapshot: ConnectorSnapshot | null;
  filterState?: IncomingFilterState | null;
}

export interface EmailForwardingSummary {
  signedIn: boolean;
  enabled: boolean;
  paused: boolean;
  status: "active" | "paused" | "disabled" | "not_configured";
  forwardingAddress: string | null;
  usedToday: number;
  dailyCap: number;
  lastEmailReceivedAt: string | null;
}

export interface AppUiState {
  appName: string;
  appVersion: string;
  platform: PlatformKind;
  updaterStatus: UpdaterStatusEvent;
  incoming: readonly ConnectorSlotState[];
  outgoing: readonly ConnectorSlotState[];
  routes: readonly RouteStatusView[];
  lastError: string | null;
  brainStatus?: BrainRuntimeUiStatus;
  vaultLifecycle?: VaultLifecycleUiState;
  emailForwardingSummary?: EmailForwardingSummary | null;
}

export interface ExportDesktopDiagnosticsResult {
  scope: DesktopDiagnosticsScope;
  filePath: string;
  snapshot: {
    appName: string;
    appVersion: string;
    platform: PlatformKind;
    exportedAtIso: string;
    incoming: Record<string, SanitizedDiagnosticsSnapshot>;
    outgoing: Record<string, SanitizedDiagnosticsSnapshot>;
    shadowParity?: ShadowParityDiagnosticsView;
  };
}

export interface MessagingConnectorBridge {
  getState(): Promise<AppUiState>;
  onStateChanged(listener: (state: AppUiState) => void): () => void;
  onNavigateView(listener: (view: DesktopNavView) => void): () => void;

  invokeAction(
    direction: ConnectorDirection,
    connectorId: string,
    actionId: string,
    payload?: Record<string, unknown>,
  ): Promise<ConnectorActionResult>;

  filters: {
    setMode(connectorId: string, mode: "opt_out" | "opt_in"): Promise<AppUiState>;
    toggleExcluded(
      connectorId: string,
      externalId: string,
      excluded: boolean,
    ): Promise<AppUiState>;
    toggleAttachments(
      connectorId: string,
      externalId: string,
      enabled: boolean,
    ): Promise<AppUiState>;
    refreshChats(connectorId: string): Promise<AppUiState>;
  };

  routes: {
    setEnabled(incomingId: string, outgoingId: string, enabled: boolean): Promise<AppUiState>;
  };

  destinations?: {
    listCatalog(): Promise<readonly DestinationCatalogItem[]>;
    addDestination(input: AddDestinationInput): Promise<AddDestinationResult>;
  };

  brain?: {
    setPauseMode(mode: BrainPauseMode): Promise<AppUiState>;
  };

  vault?: {
    evaluateSignIn(input: VaultSignInEvaluateInput): Promise<VaultLifecycleActionResult>;
    resolveCollision(choice: VaultCollisionChoice): Promise<VaultLifecycleActionResult>;
    signOut(input: VaultSignOutInput): Promise<VaultLifecycleActionResult>;
    deleteAccount(input: VaultAccountDeletionInput): Promise<VaultLifecycleActionResult>;
    evaluateDeviceSwitch(input: VaultDeviceSwitchEvaluateInput): Promise<VaultLifecycleActionResult>;
    confirmDeviceSwitch(confirmStrandedEvidenceWarning: boolean): Promise<VaultLifecycleActionResult>;
    acknowledgeReadOnlyMode(): Promise<VaultLifecycleActionResult>;
    exportBackup(input: VaultBackupExportInput): Promise<VaultLifecycleActionResult>;
    inspectBackup(input: VaultBackupInspectInput): Promise<VaultLifecycleActionResult<VaultBackupInspectionView>>;
    restoreBackup(input: VaultBackupRestoreInput): Promise<VaultLifecycleActionResult>;
    exportOpenBundle(input: VaultOpenExportInput): Promise<VaultLifecycleActionResult<VaultOpenExportResultView>>;
    pickOpenExportDir(): Promise<string | null>;
    listCloudBackups(): Promise<VaultLifecycleActionResult<CloudBackupListResultView>>;
    runCloudBackup(input: CloudBackupRunInput): Promise<VaultLifecycleActionResult>;
    rotateCloudBackupPassword(input: CloudBackupRotatePasswordInput): Promise<VaultLifecycleActionResult>;
    restoreCloudBackup(input: CloudBackupRestoreInput): Promise<VaultLifecycleActionResult>;
    downloadCloudBackup(input: CloudBackupDownloadInput): Promise<VaultLifecycleActionResult>;
    deleteCloudBackup(backupId: string): Promise<VaultLifecycleActionResult>;
    configureCloudBackupSchedule(
      input: CloudBackupScheduleInput,
    ): Promise<VaultLifecycleActionResult<CloudBackupScheduleView>>;
    pickCloudBackupDownloadPath(defaultFilename?: string): Promise<string | null>;
    pickBackupSavePath(): Promise<string | null>;
    pickBackupOpenPath(): Promise<string | null>;
  };

  emailForwarding?: {
    getState(): Promise<EmailForwardingActionResult>;
    enable(input: EmailForwardingEnableInput): Promise<EmailForwardingActionResult>;
    rotate(): Promise<EmailForwardingActionResult>;
    update(input: EmailForwardingUpdateInput): Promise<EmailForwardingActionResult>;
  };

  aiPermissions?: {
    getState(): Promise<AiPermissionsActionResult>;
    grantLocalApp(input: AiPermissionsGrantLocalInput): Promise<AiPermissionsActionResult>;
    toggleLocalCapability(input: AiPermissionsToggleLocalInput): Promise<AiPermissionsActionResult>;
    rotateLocalAppToken(clientId: string): Promise<AiPermissionsActionResult>;
    revokeLocalApp(clientId: string): Promise<AiPermissionsActionResult>;
    revokeCloudApp(clientId: string): Promise<AiPermissionsActionResult>;
  };

  brainMigration?: {
    getState(): Promise<BrainMigrationActionResult>;
    startMigration(input?: { resumeIfPaused?: boolean }): Promise<BrainMigrationActionResult>;
    abortMigration(input?: { reason?: string }): Promise<BrainMigrationActionResult>;
    purgeLegacyCloudData(input: BrainLegacyDataPurgeInput): Promise<BrainMigrationActionResult>;
    refreshAvailability(): Promise<BrainMigrationActionResult>;
  };

  memoryExplorer?: {
    getAuthority(): Promise<MemoryExplorerActionResult<MemoryExplorerWriteAuthority>>;
    browse(input: MemoryExplorerBrowseInput): Promise<MemoryExplorerActionResult<MemoryExplorerBrowseResult>>;
    search(input: MemoryExplorerSearchInput): Promise<MemoryExplorerActionResult<MemoryExplorerSearchResult>>;
    getProvenance(
      input: MemoryExplorerProvenanceInput,
    ): Promise<MemoryExplorerActionResult<MemoryExplorerProvenanceResult>>;
    mutate(
      input: MemoryExplorerMutateInput,
    ): Promise<MemoryExplorerActionResult<MemoryExplorerMutateResult>>;
    getDecisionTrace?(
      decisionId: string,
    ): Promise<MemoryExplorerActionResult<MemoryExplorerDecisionTraceView>>;
    listRevisions?(
      limit?: number,
    ): Promise<MemoryExplorerActionResult<MemoryExplorerRevisionView[]>>;
  };

  evalParticipation?: {
    getState(): Promise<EvalParticipationActionResult>;
    setEnabled(enabled: boolean): Promise<EvalParticipationActionResult>;
  };

  checkForUpdates(): Promise<AppUiState>;
  downloadAndInstallUpdate(): Promise<AppUiState>;
  quitAndInstallUpdate(): Promise<void>;
  dismissLastError?(): Promise<AppUiState>;
  exportDiagnostics(scope: DesktopDiagnosticsScope): Promise<ExportDesktopDiagnosticsResult>;

  workspace?: {
    getState(): Promise<WorkspaceState>;
    onStateChanged(listener: (state: WorkspaceState) => void): () => void;
    setActiveTab(tab: WorkspaceTab): Promise<WorkspaceState>;
    reloadOrganizer(): Promise<void>;
    openOrganizerExternal(): Promise<void>;
  };

  externalAssistants?: {
    getState(): Promise<ExternalAssistantsUiState>;
    discover(): Promise<ExternalAssistantsUiState>;
    setApproval(input: {
      provider: "chatgpt" | "claude" | "gemini";
      approved?: boolean;
      canFeedQa?: boolean;
      canTaskDelegation?: boolean;
    }): Promise<ExternalAssistantsUiState>;
  };
}

export interface ExternalAssistantUiItem {
  provider: "chatgpt" | "claude" | "gemini";
  displayName: string;
  cliBinary: string;
  installed: boolean;
  signedIn: boolean;
  statusLabel: string;
  cliVersion: string | null;
  accountLabel: string | null;
  approved: boolean;
  canFeedQa: boolean;
  canTaskDelegation: boolean;
}

export interface ExternalAssistantsUiState {
  assistants: ExternalAssistantUiItem[];
  lastSyncedAtIso: string | null;
  syncError: string | null;
}

export type WorkspaceTab = "organizer" | "brain";

export interface OrganizerViewStatus {
  status: "idle" | "loading" | "ready" | "offline";
  url: string;
  errorDescription?: string | null;
  unreadCount: number;
}

export interface WorkspaceState {
  activeTab: WorkspaceTab;
  returnLabel: string | null;
  organizer: OrganizerViewStatus;
}

export interface DesktopEmbeddedOrganizerBridge {
  readonly isDesktopEmbedded: true;
  openBrainView(options?: {
    kind?: "overview" | "memory-explorer" | "vault" | "settings";
    returnLabel?: string;
  }): Promise<void>;
  setUnreadCount(count: number): void;
}
