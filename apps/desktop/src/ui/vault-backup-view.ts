import type {
  AppUiState,
  CloudBackupListResultView,
  CloudBackupScheduleView,
  MessagingConnectorBridge,
  VaultOpenExportResultView,
} from "./ipc-types.js";

export interface VaultBackupViewCallbacks {
  getCurrentState: () => AppUiState | null;
  setFeedback: (feedback: { tone: "ok" | "error"; message: string } | null) => void;
  renderState: (state: AppUiState) => void;
  reportAsyncError: (err: unknown) => void;
}

type InlineFeedback = { tone: "ok" | "error"; message: string } | null;

let openExportDirDraft = "";
let openExportIncludeAttachments = true;
let lastOpenExportResult: VaultOpenExportResultView | null = null;
let openExportFeedback: InlineFeedback = null;

let cloudBackupListState: CloudBackupListResultView | null = null;
let cloudBackupScheduleState: CloudBackupScheduleView | null = null;
let cloudBackupAutoLoadAttempted = false;
let cloudBackupAutoLoadInFlight = false;
let cloudBackupPasswordDraft = "";
let cloudBackupInlineFeedback: InlineFeedback = null;
let cloudRunFeedback: InlineFeedback = null;
let cloudRotateOldPasswordDraft = "";
let cloudRotateNewPasswordDraft = "";
let cloudRotateFeedback: InlineFeedback = null;
let cloudRestorePasswordDraft = "";
let cloudRestoreConfirmOverwrite = false;
let cloudVersionsFeedback: InlineFeedback = null;

function createInlineFeedbackBanner(feedback: NonNullable<InlineFeedback>): HTMLDivElement {
  const el = document.createElement("div");
  el.className = feedback.tone === "ok" ? "banner ok" : "banner error";
  el.style.marginTop = "8px";
  el.style.marginBottom = "8px";
  el.textContent = feedback.message;
  return el;
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function renderOpenExportAndCloudBackupCards(
  frag: DocumentFragment,
  vaultApi: MessagingConnectorBridge["vault"],
  callbacks: VaultBackupViewCallbacks,
): void {
  // Open Standard Vault Export (zero lock-in)
  const openExportCard = document.createElement("div");
  openExportCard.className = "card";
  const oh2 = document.createElement("h2");
  oh2.textContent = "Open Standard Vault Export (JSONL, Markdown, ICS, VCF)";
  const oSub = document.createElement("div");
  oSub.className = "sub";
  oSub.style.marginBottom = "10px";
  oSub.textContent =
    "Plain unencrypted directory export with README.md, SCHEMA.md, sha256 manifest, JSONL tables, Markdown notes, attachments, calendar.ics, and contacts.vcf.";
  openExportCard.append(oh2, oSub);

  const openForm = document.createElement("div");
  openForm.className = "ui-form";

  const dirRow = document.createElement("div");
  dirRow.className = "row";
  const dirInput = document.createElement("input");
  dirInput.type = "text";
  dirInput.placeholder = "/path/to/open-vault-export";
  dirInput.style.flex = "1";
  dirInput.value = openExportDirDraft;
  dirInput.dataset["focusKey"] = "vault:open-export-dir";
  dirInput.addEventListener("input", () => {
    openExportDirDraft = dirInput.value;
  });

  const dirBrowseBtn = document.createElement("button");
  dirBrowseBtn.type = "button";
  dirBrowseBtn.className = "btn";
  dirBrowseBtn.textContent = "Choose Folder…";
  dirBrowseBtn.dataset["focusKey"] = "vault:open-export-browse";
  dirBrowseBtn.addEventListener("click", () => {
    if (!vaultApi) return;
    void vaultApi
      .pickOpenExportDir()
      .then((picked) => {
        if (picked) {
          openExportDirDraft = picked;
          const st = callbacks.getCurrentState();
          if (st) callbacks.renderState(st);
        }
      })
      .catch(callbacks.reportAsyncError);
  });
  dirRow.append(dirInput, dirBrowseBtn);

  const attWrap = document.createElement("div");
  attWrap.className = "ui-form-field inline";
  const attCb = document.createElement("input");
  attCb.type = "checkbox";
  attCb.id = "vault-open-export-attachments";
  attCb.checked = openExportIncludeAttachments;
  attCb.dataset["focusKey"] = "vault:open-export-attachments";
  attCb.addEventListener("change", () => {
    openExportIncludeAttachments = attCb.checked;
  });
  const attLbl = document.createElement("label");
  attLbl.htmlFor = "vault-open-export-attachments";
  attLbl.className = "ui-form-label";
  attLbl.textContent = "Include attachment binary files";
  attWrap.append(attCb, attLbl);

  const openExportBtn = document.createElement("button");
  openExportBtn.type = "button";
  openExportBtn.className = "btn";
  openExportBtn.textContent = "Export Open Standard Bundle";
  openExportBtn.dataset["focusKey"] = "vault:open-export-submit";
  openExportBtn.addEventListener("click", () => {
    if (!vaultApi) return;
    void vaultApi
      .exportOpenBundle({
        outputDir: openExportDirDraft,
        includeAttachments: openExportIncludeAttachments,
      })
      .then((res) => {
        if (res.ok && res.data) {
          lastOpenExportResult = res.data;
          callbacks.setFeedback(null);
          openExportFeedback = {
            tone: "ok",
            message: `Open Vault exported and verified (${res.data.verifiedFileCount} files) to ${res.data.outputDir}.`,
          };
        } else {
          callbacks.setFeedback(null);
          openExportFeedback = {
            tone: "error",
            message: res.errorMessage ?? "Failed to export open Vault bundle.",
          };
        }
        callbacks.renderState(res.state);
      })
      .catch(callbacks.reportAsyncError);
  });

  openForm.append(dirRow, attWrap, openExportBtn);
  openExportCard.appendChild(openForm);

  if (openExportFeedback) {
    openExportCard.appendChild(createInlineFeedbackBanner(openExportFeedback));
  }

  if (lastOpenExportResult) {
    const summary = document.createElement("div");
    summary.className = "sub";
    summary.style.marginTop = "8px";
    summary.textContent = `Last export (${lastOpenExportResult.verifiedFileCount} verified files): ${lastOpenExportResult.counts.evidence} evidence, ${lastOpenExportResult.counts.facts} facts, ${lastOpenExportResult.counts.people} people, ${lastOpenExportResult.counts.tombstones} tombstones → ${lastOpenExportResult.manifestPath}`;
    openExportCard.appendChild(summary);
  }
  frag.appendChild(openExportCard);

  // Managed Incremental Encrypted Cloud Backups
  const cloudCard = document.createElement("div");
  cloudCard.className = "card";
  const ch2 = document.createElement("h2");
  ch2.textContent = "Managed Incremental Encrypted Cloud Backups";
  const cSub = document.createElement("div");
  cSub.className = "sub";
  cSub.style.marginBottom = "10px";
  cSub.textContent =
    "Self-contained password-encrypted Vault snapshots with deduplicated content-addressed encrypted attachment blobs. Download any version before ending a subscription.";
  cloudCard.append(ch2, cSub);

  const currentUiState = callbacks.getCurrentState();
  const effectiveSchedule: CloudBackupScheduleView | null =
    currentUiState?.vaultLifecycle?.cloudBackupSchedule ??
    cloudBackupScheduleState ??
    cloudBackupListState?.schedule ??
    null;

  // Auto-load cloud backup status once per session when signed in so users don't have to click Refresh first.
  if (
    vaultApi &&
    !cloudBackupAutoLoadAttempted &&
    !cloudBackupAutoLoadInFlight &&
    cloudBackupListState === null &&
    currentUiState?.vaultLifecycle?.boundUserId &&
    !currentUiState.vaultLifecycle.signedOutLocked
  ) {
    cloudBackupAutoLoadAttempted = true;
    cloudBackupAutoLoadInFlight = true;
    void vaultApi
      .listCloudBackups()
      .then((res) => {
        if (res.ok && res.data) {
          cloudBackupListState = res.data;
          cloudBackupScheduleState = res.data.schedule;
        }
        callbacks.renderState(res.state);
      })
      .catch(() => {
        // Non-fatal on initial background load; user can retry via Refresh.
      })
      .finally(() => {
        cloudBackupAutoLoadInFlight = false;
      });
  }

  const refreshRow = document.createElement("div");
  refreshRow.className = "row";
  refreshRow.style.marginBottom = "10px";
  const refreshBtn = document.createElement("button");
  refreshBtn.type = "button";
  refreshBtn.className = "btn";
  refreshBtn.textContent = "Refresh Cloud Backup Status";
  refreshBtn.dataset["focusKey"] = "vault:cloud-backup-refresh";
  refreshBtn.addEventListener("click", () => {
    if (!vaultApi) return;
    void vaultApi
      .listCloudBackups()
      .then((res) => {
        if (res.ok && res.data) {
          cloudBackupListState = res.data;
          cloudBackupScheduleState = res.data.schedule;
          cloudBackupInlineFeedback = null;
          callbacks.setFeedback(null);
        } else {
          cloudBackupInlineFeedback = {
            tone: "error",
            message: res.errorMessage ?? "Failed to load managed cloud backups.",
          };
        }
        callbacks.renderState(res.state);
      })
      .catch(callbacks.reportAsyncError);
  });

  const schedBtn = document.createElement("button");
  schedBtn.type = "button";
  schedBtn.className = "btn";
  const schedEnabled = effectiveSchedule?.enabled ?? false;
  const hasStoredPassword = effectiveSchedule?.hasStoredPassword ?? false;
  schedBtn.textContent = schedEnabled ? "Pause Daily Auto-Backup" : "Enable Daily Auto-Backup";
  schedBtn.dataset["focusKey"] = "vault:cloud-backup-schedule";
  schedBtn.addEventListener("click", () => {
    if (!vaultApi) return;
    const enabling = !schedEnabled;
    if (enabling && !hasStoredPassword && cloudBackupPasswordDraft.length === 0) {
      callbacks.setFeedback(null);
      cloudBackupInlineFeedback = {
        tone: "error",
        message:
          "Enter your cloud backup encryption password below first so daily auto-backup can save it securely in your OS keychain.",
      };
      const st = callbacks.getCurrentState();
      if (st) callbacks.renderState(st);
      return;
    }
    void vaultApi
      .configureCloudBackupSchedule({
        enabled: enabling,
        ...(enabling && cloudBackupPasswordDraft.length > 0
          ? { password: cloudBackupPasswordDraft }
          : {}),
      })
      .then((res) => {
        if (res.ok && res.data) {
          cloudBackupScheduleState = res.data;
          if (cloudBackupListState) {
            cloudBackupListState = { ...cloudBackupListState, schedule: res.data };
          }
          if (enabling && cloudBackupPasswordDraft.length > 0) {
            cloudBackupPasswordDraft = "";
          }
          callbacks.setFeedback(null);
          cloudBackupInlineFeedback = {
            tone: "ok",
            message: res.data.enabled
              ? `Daily managed cloud backup schedule enabled${res.data.nextScheduledRunAt ? ` (next run ${res.data.nextScheduledRunAt})` : ""}.`
              : "Daily managed cloud backup schedule paused.",
          };
        } else {
          callbacks.setFeedback(null);
          cloudBackupInlineFeedback = {
            tone: "error",
            message: res.errorMessage ?? "Failed to update backup schedule.",
          };
        }
        callbacks.renderState(res.state);
      })
      .catch(callbacks.reportAsyncError);
  });

  refreshRow.append(refreshBtn, schedBtn);

  if (hasStoredPassword) {
    const forgetPwBtn = document.createElement("button");
    forgetPwBtn.type = "button";
    forgetPwBtn.className = "btn";
    forgetPwBtn.textContent = "Forget Saved Password";
    forgetPwBtn.dataset["focusKey"] = "vault:cloud-backup-forget-password";
    forgetPwBtn.addEventListener("click", () => {
      if (!vaultApi) return;
      void vaultApi
        .configureCloudBackupSchedule({ enabled: false, clearStoredPassword: true })
        .then((res) => {
          if (res.ok && res.data) {
            cloudBackupScheduleState = res.data;
            if (cloudBackupListState) {
              cloudBackupListState = { ...cloudBackupListState, schedule: res.data };
            }
            callbacks.setFeedback(null);
            cloudBackupInlineFeedback = {
              tone: "ok",
              message: "Saved backup password removed from local keychain and daily auto-backup paused.",
            };
          } else {
            callbacks.setFeedback(null);
            cloudBackupInlineFeedback = {
              tone: "error",
              message: res.errorMessage ?? "Failed to clear saved backup password.",
            };
          }
          callbacks.renderState(res.state);
        })
        .catch(callbacks.reportAsyncError);
    });
    refreshRow.append(forgetPwBtn);
  }

  cloudCard.appendChild(refreshRow);

  if (cloudBackupInlineFeedback) {
    cloudCard.appendChild(createInlineFeedbackBanner(cloudBackupInlineFeedback));
  }

  if (effectiveSchedule) {
    const schedBanner = document.createElement("div");
    schedBanner.className = effectiveSchedule.lastError
      ? "banner warn"
      : effectiveSchedule.enabled
        ? "banner ok"
        : "banner";
    const sTitle = document.createElement("div");
    sTitle.className = "banner-title";
    sTitle.textContent = effectiveSchedule.enabled
      ? "Daily Auto-Backup: ENABLED"
      : "Daily Auto-Backup: PAUSED";
    const sBody = document.createElement("div");
    sBody.className = "banner-body";
    const parts: string[] = [
      effectiveSchedule.hasStoredPassword
        ? "Backup password saved in local OS keychain"
        : "No backup password saved locally",
    ];
    if (effectiveSchedule.lastScheduledRunAt) {
      parts.push(`Last auto-backup ${effectiveSchedule.lastScheduledRunAt}`);
    }
    if (effectiveSchedule.enabled && effectiveSchedule.nextScheduledRunAt) {
      parts.push(`Next scheduled ${effectiveSchedule.nextScheduledRunAt}`);
    }
    if (effectiveSchedule.lastError) {
      parts.push(`Last error: ${effectiveSchedule.lastError}`);
    }
    sBody.textContent = parts.join(" · ");
    schedBanner.append(sTitle, sBody);
    cloudCard.appendChild(schedBanner);
  }

  if (cloudBackupListState) {
    const h = cloudBackupListState.health;
    const hBanner = document.createElement("div");
    hBanner.className =
      h.healthStatus === "healthy" ? "banner ok" : h.healthStatus === "stale" ? "banner warn" : "banner warn";
    const hTitle = document.createElement("div");
    hTitle.className = "banner-title";
    hTitle.textContent = `Cloud Backup Health: ${h.healthStatus.toUpperCase()}`;
    const hBody = document.createElement("div");
    hBody.className = "banner-body";
    hBody.textContent = `${h.versionCount} version(s) · ${formatByteSize(h.totalStoredBytes)} stored · Latest seq #${h.latestSequenceNumber} · Watermark #${h.latestBackupWatermarkSeq}${h.lastVerifiedAt ? ` · Last verified ${h.lastVerifiedAt}` : ""}`;
    hBanner.append(hTitle, hBody);
    cloudCard.appendChild(hBanner);
  }

  // Create incremental cloud backup form
  const runForm = document.createElement("div");
  runForm.className = "ui-form";
  const runPwInput = document.createElement("input");
  runPwInput.type = "password";
  runPwInput.placeholder = hasStoredPassword
    ? "Using saved keychain password (enter to override)"
    : "Cloud backup encryption password";
  runPwInput.value = cloudBackupPasswordDraft;
  runPwInput.dataset["focusKey"] = "vault:cloud-backup-password";
  runPwInput.addEventListener("input", () => {
    cloudBackupPasswordDraft = runPwInput.value;
  });
  const runBtn = document.createElement("button");
  runBtn.type = "button";
  runBtn.className = "btn primary";
  runBtn.textContent = "Run Incremental Cloud Backup Now";
  runBtn.dataset["focusKey"] = "vault:cloud-backup-run";
  runBtn.addEventListener("click", () => {
    if (!vaultApi) return;
    void vaultApi
      .runCloudBackup({ password: cloudBackupPasswordDraft })
      .then((res) => {
        if (res.ok) {
          cloudBackupPasswordDraft = "";
          callbacks.setFeedback(null);
          cloudRunFeedback = {
            tone: "ok",
            message: "Incremental encrypted cloud backup uploaded, verified, and watermark reported.",
          };
          return vaultApi.listCloudBackups().then((listRes) => {
            if (listRes.ok && listRes.data) {
              cloudBackupListState = listRes.data;
              cloudBackupScheduleState = listRes.data.schedule;
            }
            callbacks.renderState(listRes.state);
          });
        }
        callbacks.setFeedback(null);
        cloudRunFeedback = {
          tone: "error",
          message: res.errorMessage ?? "Cloud backup upload failed.",
        };
        callbacks.renderState(res.state);
      })
      .catch(callbacks.reportAsyncError);
  });
  runForm.append(runPwInput, runBtn);
  cloudCard.appendChild(runForm);
  if (cloudRunFeedback) {
    cloudCard.appendChild(createInlineFeedbackBanner(cloudRunFeedback));
  }

  // Rotate password form
  const rotHeading = document.createElement("div");
  rotHeading.className = "section-heading";
  rotHeading.textContent = "Rotate Cloud Backup Password (No Blob Re-Upload)";
  const rotForm = document.createElement("div");
  rotForm.className = "ui-form";
  const oldPwInput = document.createElement("input");
  oldPwInput.type = "password";
  oldPwInput.placeholder = "Current backup password";
  oldPwInput.value = cloudRotateOldPasswordDraft;
  oldPwInput.dataset["focusKey"] = "vault:cloud-rotate-old";
  oldPwInput.addEventListener("input", () => {
    cloudRotateOldPasswordDraft = oldPwInput.value;
  });
  const newPwInput = document.createElement("input");
  newPwInput.type = "password";
  newPwInput.placeholder = "New backup password";
  newPwInput.value = cloudRotateNewPasswordDraft;
  newPwInput.dataset["focusKey"] = "vault:cloud-rotate-new";
  newPwInput.addEventListener("input", () => {
    cloudRotateNewPasswordDraft = newPwInput.value;
  });
  const rotBtn = document.createElement("button");
  rotBtn.type = "button";
  rotBtn.className = "btn";
  rotBtn.textContent = "Rotate Backup Password";
  rotBtn.dataset["focusKey"] = "vault:cloud-rotate-submit";
  rotBtn.addEventListener("click", () => {
    if (!vaultApi) return;
    void vaultApi
      .rotateCloudBackupPassword({
        oldPassword: cloudRotateOldPasswordDraft,
        newPassword: cloudRotateNewPasswordDraft,
      })
      .then((res) => {
        if (res.ok) {
          cloudRotateOldPasswordDraft = "";
          cloudRotateNewPasswordDraft = "";
          callbacks.setFeedback(null);
          cloudRotateFeedback = {
            tone: "ok",
            message: "Cloud backup password rotated (manifest DEKs re-wrapped with zero blob re-uploads).",
          };
          return vaultApi.listCloudBackups().then((listRes) => {
            if (listRes.ok && listRes.data) {
              cloudBackupListState = listRes.data;
              cloudBackupScheduleState = listRes.data.schedule;
            }
            callbacks.renderState(listRes.state);
          });
        }
        callbacks.setFeedback(null);
        cloudRotateFeedback = {
          tone: "error",
          message: res.errorMessage ?? "Failed to rotate backup password.",
        };
        callbacks.renderState(res.state);
      })
      .catch(callbacks.reportAsyncError);
  });
  rotForm.append(oldPwInput, newPwInput, rotBtn);
  cloudCard.append(rotHeading, rotForm);
  if (cloudRotateFeedback) {
    cloudCard.appendChild(createInlineFeedbackBanner(cloudRotateFeedback));
  }

  // Version restore password + confirmation + table
  if (cloudBackupListState && cloudBackupListState.backups.length > 0) {
    const verHeading = document.createElement("div");
    verHeading.className = "section-heading";
    verHeading.textContent = "Cloud Backup Versions";
    cloudCard.appendChild(verHeading);

    const crPwInput = document.createElement("input");
    crPwInput.type = "password";
    crPwInput.placeholder = "Password for restoring a cloud version";
    crPwInput.value = cloudRestorePasswordDraft;
    crPwInput.dataset["focusKey"] = "vault:cloud-restore-password";
    crPwInput.addEventListener("input", () => {
      cloudRestorePasswordDraft = crPwInput.value;
    });

    const crWrap = document.createElement("div");
    crWrap.className = "ui-form-field inline";
    const crConfirm = document.createElement("input");
    crConfirm.type = "checkbox";
    crConfirm.id = "vault-cloud-restore-confirm";
    crConfirm.checked = cloudRestoreConfirmOverwrite;
    crConfirm.dataset["focusKey"] = "vault:cloud-restore-confirm";
    crConfirm.addEventListener("change", () => {
      cloudRestoreConfirmOverwrite = crConfirm.checked;
    });
    const crLbl = document.createElement("label");
    crLbl.htmlFor = "vault-cloud-restore-confirm";
    crLbl.className = "ui-form-label";
    crLbl.textContent = "Confirm point-in-time overwrite before restoring a cloud backup version.";
    crWrap.append(crConfirm, crLbl);
    cloudCard.append(crPwInput, crWrap);
    if (cloudVersionsFeedback) {
      cloudCard.appendChild(createInlineFeedbackBanner(cloudVersionsFeedback));
    }

    for (const ver of cloudBackupListState.backups) {
      const row = document.createElement("div");
      row.className = "row";
      row.style.justifyContent = "space-between";
      row.style.marginTop = "8px";
      const meta = document.createElement("div");
      meta.className = "sub";
      meta.textContent = `#${ver.sequenceNumber} · ${ver.status} · ${ver.isIncremental ? "Incremental" : "Full"} · Watermark #${ver.backupWatermarkSeq} · ${formatByteSize(ver.totalVaultBytes)} · ${ver.createdAt}`;
      const btns = document.createElement("div");
      btns.className = "row";

      const dlBtn = document.createElement("button");
      dlBtn.type = "button";
      dlBtn.className = "btn";
      dlBtn.textContent = "Download";
      dlBtn.addEventListener("click", () => {
        if (!vaultApi) return;
        void vaultApi
          .pickCloudBackupDownloadPath(`mnevie-cloud-backup-v${ver.sequenceNumber}.json`)
          .then((destPath) => {
            if (!destPath) return;
            return vaultApi.downloadCloudBackup({ backupId: ver.backupId, destPath }).then((res) => {
              callbacks.setFeedback(null);
              cloudVersionsFeedback = {
                tone: res.ok ? "ok" : "error",
                message: res.ok
                  ? `Downloaded cloud backup #${ver.sequenceNumber} to ${destPath}.`
                  : (res.errorMessage ?? "Download failed."),
              };
              callbacks.renderState(res.state);
            });
          })
          .catch(callbacks.reportAsyncError);
      });

      const restoreVerBtn = document.createElement("button");
      restoreVerBtn.type = "button";
      restoreVerBtn.className = "btn danger";
      restoreVerBtn.textContent = "Restore";
      restoreVerBtn.addEventListener("click", () => {
        if (!vaultApi) return;
        void vaultApi
          .restoreCloudBackup({
            backupId: ver.backupId,
            password: cloudRestorePasswordDraft,
            confirmPointInTimeOverwrite: cloudRestoreConfirmOverwrite,
          })
          .then((res) => {
            if (res.ok) {
              cloudRestorePasswordDraft = "";
              cloudRestoreConfirmOverwrite = false;
              callbacks.setFeedback(null);
              cloudVersionsFeedback = {
                tone: "ok",
                message: `Restored Vault from cloud backup #${ver.sequenceNumber}.`,
              };
            } else {
              callbacks.setFeedback(null);
              cloudVersionsFeedback = {
                tone: "error",
                message: res.errorMessage ?? "Cloud backup restore failed.",
              };
            }
            callbacks.renderState(res.state);
          })
          .catch(callbacks.reportAsyncError);
      });

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "btn";
      delBtn.textContent = "Delete";
      delBtn.addEventListener("click", () => {
        if (!vaultApi) return;
        void vaultApi
          .deleteCloudBackup(ver.backupId)
          .then((res) => {
            if (res.ok) {
              callbacks.setFeedback(null);
              cloudVersionsFeedback = {
                tone: "ok",
                message: `Deleted cloud backup #${ver.sequenceNumber} (shared attachment blobs retained if still referenced).`,
              };
              return vaultApi.listCloudBackups().then((listRes) => {
                if (listRes.ok && listRes.data) {
                  cloudBackupListState = listRes.data;
                }
                callbacks.renderState(listRes.state);
              });
            }
            callbacks.setFeedback(null);
            cloudVersionsFeedback = {
              tone: "error",
              message: res.errorMessage ?? "Delete failed.",
            };
            callbacks.renderState(res.state);
          })
          .catch(callbacks.reportAsyncError);
      });

      btns.append(dlBtn, restoreVerBtn, delBtn);
      row.append(meta, btns);
      cloudCard.appendChild(row);
    }
  }

  frag.appendChild(cloudCard);
}
