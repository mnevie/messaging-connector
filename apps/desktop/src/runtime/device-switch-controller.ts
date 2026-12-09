export type DeviceSwitchReason =
  | "none"
  | "confirmed_another_holder"
  | "cloud_authority_mismatch";

export interface DeviceSwitchPromptState {
  required: boolean;
  reason: DeviceSwitchReason;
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

export interface EvaluateDeviceSwitchInput {
  leaseStatus: "unleased" | "active_self" | "superseded_other";
  localVaultId: string;
  localWriterGeneration: number;
  cloudActiveVaultId: string | null;
  cloudWriterGeneration: number;
  currentHolderDeviceLabel?: string | null;
  currentHolderLastActiveAtIso?: string | null;
  strandedOfflineEvidenceCount: number;
}

export interface ConfirmDeviceSwitchResult {
  switched: boolean;
  newWriterGeneration: number;
  readOnlyMode: boolean;
  strandedEvidenceNote: string | null;
  state: DeviceSwitchPromptState;
}

export interface DeviceSwitchControllerDeps {
  acquireCloudAuthorityAndLease: (params: {
    vaultId: string;
    expectedMinGeneration: number;
  }) => Promise<{ writerGeneration: number }>;
  onStateUpdated?: (state: DeviceSwitchPromptState) => void;
}

/**
 * Guided second-device switch controller.
 *
 * Ensures split-brain writes never happen: when another device holds the active
 * writer lease (`confirmed_another_holder`) or cloud authority belongs to another
 * vault, this device enters strict read-only mode immediately and surfaces explicit
 * warnings about any stranded offline evidence before acquiring a higher `writerGeneration`.
 */
export class DeviceSwitchController {
  private readonly deps: DeviceSwitchControllerDeps;
  private state: DeviceSwitchPromptState = {
    required: false,
    reason: "none",
    readOnlyMode: false,
    currentHolderDeviceLabel: null,
    currentHolderVaultId: null,
    currentHolderLastActiveAtIso: null,
    cloudWriterGeneration: 1,
    localWriterGeneration: 1,
    strandedOfflineEvidenceCount: 0,
    readOnlyExportAvailable: true,
    warningMessage: null,
  };

  constructor(deps: DeviceSwitchControllerDeps) {
    this.deps = deps;
  }

  getState(): DeviceSwitchPromptState {
    return structuredClone(this.state);
  }

  evaluate(input: EvaluateDeviceSwitchInput): DeviceSwitchPromptState {
    const isSuperseded = input.leaseStatus === "superseded_other";
    const isAuthorityMismatch =
      input.cloudActiveVaultId !== null && input.cloudActiveVaultId !== input.localVaultId;

    if (!isSuperseded && !isAuthorityMismatch) {
      this.state = {
        required: false,
        reason: "none",
        readOnlyMode: false,
        currentHolderDeviceLabel: null,
        currentHolderVaultId: input.cloudActiveVaultId,
        currentHolderLastActiveAtIso: null,
        cloudWriterGeneration: input.cloudWriterGeneration,
        localWriterGeneration: input.localWriterGeneration,
        strandedOfflineEvidenceCount: Math.max(0, input.strandedOfflineEvidenceCount),
        readOnlyExportAvailable: true,
        warningMessage: null,
      };
      this.deps.onStateUpdated?.(this.getState());
      return this.getState();
    }

    const reason: DeviceSwitchReason = isSuperseded
      ? "confirmed_another_holder"
      : "cloud_authority_mismatch";
    const holderLabel = input.currentHolderDeviceLabel?.trim() || "Another Mac";
    const stranded = Math.max(0, input.strandedOfflineEvidenceCount);

    const strandedWarning =
      stranded > 0
        ? ` Warning: ${stranded} local message(s) on the superseded device are not yet synced or backed up and cannot be delta-merged automatically; export a .mnevie-vault backup or inspect them in read-only mode.`
        : " Any offline evidence captured on the former device after switching will remain read-only on that device and is not delta-merged automatically.";

    const warningMessage =
      reason === "confirmed_another_holder"
        ? `${holderLabel} currently holds the active Brain writer lease (generation ${input.cloudWriterGeneration}). This device is in strict read-only mode.${strandedWarning}`
        : `Your Mnevie account is currently active on ${holderLabel} (${input.cloudActiveVaultId}). Switching active writer authority to this device will lock the previous device to read-only mode.${strandedWarning}`;

    this.state = {
      required: true,
      reason,
      readOnlyMode: true,
      currentHolderDeviceLabel: holderLabel,
      currentHolderVaultId: input.cloudActiveVaultId,
      currentHolderLastActiveAtIso: input.currentHolderLastActiveAtIso ?? null,
      cloudWriterGeneration: input.cloudWriterGeneration,
      localWriterGeneration: input.localWriterGeneration,
      strandedOfflineEvidenceCount: stranded,
      readOnlyExportAvailable: true,
      warningMessage,
    };
    this.deps.onStateUpdated?.(this.getState());
    return this.getState();
  }

  acknowledgeReadOnlyMode(): DeviceSwitchPromptState {
    this.state = {
      ...this.state,
      required: false,
      readOnlyMode: true,
    };
    this.deps.onStateUpdated?.(this.getState());
    return this.getState();
  }

  async confirmSwitchToThisDevice(params: {
    localVaultId: string;
    confirmStrandedEvidenceWarning: boolean;
  }): Promise<ConfirmDeviceSwitchResult> {
    if (!params.confirmStrandedEvidenceWarning) {
      throw new Error(
        "Switching active writer device requires confirmStrandedEvidenceWarning=true.",
      );
    }

    const expectedMinGeneration = Math.max(
      this.state.cloudWriterGeneration,
      this.state.localWriterGeneration,
    ) + 1;

    const { writerGeneration } = await this.deps.acquireCloudAuthorityAndLease({
      vaultId: params.localVaultId,
      expectedMinGeneration,
    });

    const strandedNote =
      this.state.strandedOfflineEvidenceCount > 0
        ? `${this.state.strandedOfflineEvidenceCount} stranded offline item(s) remain read-only on the previous device until exported.`
        : null;

    this.state = {
      required: false,
      reason: "none",
      readOnlyMode: false,
      currentHolderDeviceLabel: null,
      currentHolderVaultId: params.localVaultId,
      currentHolderLastActiveAtIso: null,
      cloudWriterGeneration: writerGeneration,
      localWriterGeneration: writerGeneration,
      strandedOfflineEvidenceCount: 0,
      readOnlyExportAvailable: true,
      warningMessage: null,
    };
    this.deps.onStateUpdated?.(this.getState());

    return {
      switched: true,
      newWriterGeneration: writerGeneration,
      readOnlyMode: false,
      strandedEvidenceNote: strandedNote,
      state: this.getState(),
    };
  }
}
