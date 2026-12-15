import { describe, expect, it, vi } from "vitest";
import {
  PerProfileOrganizerPartitionManager,
  buildOrganizerWebPreferencesForProfile,
  getOrganizerPartitionForProfile,
} from "./control-window.js";
import {
  DaemonWebBridge,
  WebApiBridgeError,
  type EventSourceLike,
  type WebAuthStatusResponse,
  type WebConnectorItem,
  type WebHostDiagnostics,
  type WebMeHealthView,
  type WebOrganizerHandoffResponse,
  type WebStagedRestoreResponse,
} from "./web-bridge.js";

class MockClassList {
  private readonly set = new Set<string>();
  constructor(private readonly el: MockElement) {}
  add(...tokens: string[]) {
    for (const t of tokens) this.set.add(t);
    this.el["_className"] = [...this.set].join(" ");
  }
  remove(...tokens: string[]) {
    for (const t of tokens) this.set.delete(t);
    this.el["_className"] = [...this.set].join(" ");
  }
  toggle(token: string, force?: boolean) {
    if (force === undefined) {
      if (this.set.has(token)) this.set.delete(token);
      else this.set.add(token);
    } else if (force) {
      this.set.add(token);
    } else {
      this.set.delete(token);
    }
    this.el["_className"] = [...this.set].join(" ");
  }
  contains(token: string) {
    return this.set.has(token);
  }
  sync(val: string) {
    this.set.clear();
    for (const p of val.split(/\s+/).filter(Boolean)) this.set.add(p);
  }
}

class MockElement {
  id = "";
  private _className = "";
  get className() {
    return this._className;
  }
  set className(val: string) {
    this._className = val;
    this.classList.sync(val);
  }
  classList = new MockClassList(this);
  children: MockElement[] = [];
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  textContent = "";
  type = "";
  value = "";
  checked = false;
  href = "";
  target = "";
  rel = "";
  placeholder = "";
  accept = "";
  style: Record<string, string> = {};
  private listeners = new Map<string, Array<(ev?: unknown) => void>>();

  constructor(public readonly tagName: string) {}

  appendChild<T extends MockElement>(child: T): T {
    if (child.tagName === "FRAGMENT") {
      this.children.push(...child.children);
    } else {
      this.children.push(child);
    }
    return child;
  }

  append(...nodes: Array<MockElement | string>) {
    for (const n of nodes) {
      if (typeof n === "string") {
        const t = new MockElement("#text");
        t.textContent = n;
        this.children.push(t);
      } else {
        this.appendChild(n);
      }
    }
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
    if (name === "id") this.id = value;
    if (name === "class") this.className = value;
  }

  addEventListener(type: string, listener: (ev?: unknown) => void) {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }

  click() {
    for (const l of this.listeners.get("click") ?? []) {
      l({ preventDefault: () => {}, target: this });
    }
  }

  fireInput(val: string) {
    this.value = val;
    for (const l of this.listeners.get("input") ?? []) {
      l({ target: this });
    }
  }
}

function walkTree(root: MockElement): MockElement[] {
  const out: MockElement[] = [root];
  for (const child of root.children) {
    out.push(...walkTree(child));
  }
  return out;
}

function collectText(root: MockElement): string {
  return walkTree(root)
    .map((n) => n.textContent)
    .filter(Boolean)
    .join(" ");
}

function withMockDocument<T>(fn: () => T): T {
  const g = globalThis as Record<string, unknown>;
  const prevDoc = g["document"];
  g["document"] = {
    createElement: (tag: string) => new MockElement(tag.toUpperCase()),
    createDocumentFragment: () => new MockElement("FRAGMENT"),
  };
  try {
    return fn();
  } finally {
    g["document"] = prevDoc;
  }
}

async function loadHouseholdViewsModule(): Promise<{
  buildOverviewHealthSummaryModel: (params: {
    health: WebMeHealthView;
  }) => {
    overallStatus: string;
    statusLabel: string;
    updatesDiagnosticsTarget: string;
    urgentWarnings: Array<{ code: string }>;
  };
  buildRoleScopedDiagnosticsModel: (params: {
    role: "admin" | "member";
    ownHealth: WebMeHealthView;
    ownProfile: { profileId: string; displayName: string; role: "admin" | "member" };
    adminDiagnostics?: WebHostDiagnostics | null;
  }) => {
    roleScope: "admin" | "member";
    temperatureSensors: Array<{ sensorId: string; displayValue: string; status: string }>;
    profiles: Array<{ profileId: string; displayName: string }>;
  };
  renderAuthLandingOrPickerView: (params: {
    authStatus: WebAuthStatusResponse;
    pendingDeviceAuth: {
      ok: true;
      flowId: string;
      browserChallenge: string;
      verificationUri: string;
      verificationUriComplete: string;
      userCode: string;
      expiresAt: string;
      intervalSec: number;
    } | null;
    onStartSignIn: (profileId?: string) => void;
    onCompleteSignInPoll: () => void;
    onRedeemInvitation: (input: { inviteToken: string; displayName: string }) => void;
  }) => MockElement;
  renderHouseholdSourcesCard: (params: {
    connectors: readonly WebConnectorItem[];
    onConnectorAction: (
      connectorId: string,
      action: string,
      payload?: Record<string, unknown>,
    ) => void;
  }) => MockElement;
  renderStreamingVaultBackupsCard: (params: {
    stagedRestore: WebStagedRestoreResponse | null;
    onExportEncrypted: (password: string) => void;
    onStageRestore: (file: Blob, filename: string, password: string) => void;
    onCommitRestore: (input: {
      stagingHandle: string;
      confirmPointInTimeOverwrite: boolean;
      confirmDeviceSwitchHandoff: boolean;
      confirmStrandedEvidenceWarning: boolean;
    }) => void;
  }) => MockElement;
  renderBrowserOrganizerHandoffCard: (handoff: WebOrganizerHandoffResponse) => MockElement;
  renderOverviewHealthSummaryCard: (params: {
    model: unknown;
    onOpenUpdatesDiagnostics: () => void;
  }) => MockElement;
  renderUpdatesAndDiagnosticsPanel: (params: {
    model: unknown;
    exportUrl?: string;
  }) => MockElement;
}> {
  const modPath = "./household-views.js";
  return (await import(modPath)) as never;
}

describe("ADR 008 Phase 4: web-bridge.ts, Household Views & Per-Profile Organizer Isolation (MNE-872, MNE-873, MNE-874)", () => {
  it("enforces credentials: same-origin, CSRF & session-generation fencing, bfcache private DOM clearing, and zero native/host-path methods in web-bridge.ts", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    let staleMode = false;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith("/api/v1/auth/status")) {
        return new Response(
          JSON.stringify({
            ok: true,
            setupState: "claimed",
            mode: "family",
            hostKind: "headless",
            platform: "linux",
            listenerKind: "lan_direct",
            lanEnabled: true,
            directHostname: "box.mnevie.direct",
            session: staleMode
              ? null
              : {
                  sessionId: "s-1",
                  profileId: "prof_1",
                  displayName: "Alice",
                  avatarId: "cat",
                  role: "admin",
                  sessionGeneration: 2,
                  authSource: "cloud_ui_login",
                  expiresAtIso: "2026-07-15T22:00:00.000Z",
                  idleTimeoutMs: 900_000,
                },
            pickerProfiles: [],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/v1/me/pause")) {
        if (staleMode) {
          return new Response(
            JSON.stringify({
              ok: false,
              error: { code: "session_generation_stale", message: "Stale session generation." },
            }),
            { status: 401 },
          );
        }
        return new Response(JSON.stringify({ ok: true, pauseMode: "paused_processing" }), {
          status: 200,
        });
      }
      return new Response("{}", { status: 200 });
    };

    const sseListeners = new Map<string, (ev: { data?: string }) => void>();
    const sseClosed = vi.fn();
    const fakeEventSource: EventSourceLike = {
      addEventListener: (type, listener) => {
        sseListeners.set(type, listener);
      },
      close: sseClosed,
    };

    const windowListeners = new Map<string, (ev: { persisted?: boolean }) => void>();
    const bridge = new DaemonWebBridge({
      baseOrigin: "https://box.mnevie.direct:8443",
      fetchImpl: fakeFetch,
      eventSourceFactory: () => fakeEventSource,
      windowEvents: {
        addEventListener: (type, listener) => {
          windowListeners.set(type, listener);
        },
      },
    });

    // Never exposes host filesystem pickers or generic plugin RPC dispatch!
    const bridgeAny = bridge as unknown as Record<string, unknown>;
    expect(bridgeAny["pickBackupSavePath"]).toBeUndefined();
    expect(bridgeAny["pickBackupOpenPath"]).toBeUndefined();
    expect(bridgeAny["invokeAction"]).toBeUndefined();

    bridge.setSessionCredentials({ csrfToken: "csrf-xyz", sessionGeneration: 2 });
    await bridge.setPauseMode("paused_processing");

    const pauseCall = calls.find((c) => c.url.endsWith("/api/v1/me/pause"))!;
    expect(pauseCall.init?.credentials).toBe("same-origin");
    const hdrs = pauseCall.init?.headers as Record<string, string>;
    expect(hdrs["X-Mnevie-CSRF"]).toBe("csrf-xyz");
    expect(hdrs["X-Mnevie-Session-Generation"]).toBe("2");

    // SSE hint delivery triggers registered hint listener
    const hintsReceived: unknown[] = [];
    bridge.onEventHint((hint) => hintsReceived.push(hint));
    bridge.connectEventStream();
    sseListeners.get("hint")?.({
      data: JSON.stringify({
        version: 4,
        domain: "connectors",
        profileScope: "self",
        timestampIso: "2026-07-15T10:00:00.000Z",
      }),
    });
    expect(hintsReceived).toHaveLength(1);

    // Stale tab receives 401 session_generation_stale -> fails closed & clears CSRF/generation/SSE!
    const invalidated = vi.fn();
    bridge.onSessionInvalidated(invalidated);
    staleMode = true;
    await expect(bridge.setPauseMode("active")).rejects.toBeInstanceOf(WebApiBridgeError);
    expect(bridge.getCsrfToken()).toBeNull();
    expect(bridge.getSessionGeneration()).toBeNull();
    expect(sseClosed).toHaveBeenCalled();
    expect(invalidated).toHaveBeenCalledWith("session_generation_stale");

    // bfcache pageshow (persisted: true) clears private DOM immediately & rechecks auth status
    const clearedDom = vi.fn();
    bridge.attachBfcacheGuard(clearedDom);
    windowListeners.get("pageshow")?.({ persisted: true });
    expect(clearedDom).toHaveBeenCalledTimes(1);
  });

  it("renders zero-leak unpaired landing vs remembered Profile Picker, capability-disabled Sources + WhatsApp phone pairing, and token-free Organizer handoff", async () => {
    const views = await loadHouseholdViewsModule();

    // 1. Unpaired browser reveals ZERO profiles
    const unpairedAuth: WebAuthStatusResponse = {
      ok: true,
      setupState: "claimed",
      mode: "family",
      hostKind: "headless",
      platform: "linux",
      listenerKind: "lan_direct",
      lanEnabled: true,
      directHostname: "box.mnevie.direct",
      session: null,
      pickerProfiles: [],
    };
    const onSignIn = vi.fn();
    const unpairedDom = withMockDocument(() =>
      views.renderAuthLandingOrPickerView({
        authStatus: unpairedAuth,
        pendingDeviceAuth: null,
        onStartSignIn: onSignIn,
        onCompleteSignInPoll: () => {},
        onRedeemInvitation: () => {},
      }),
    );
    const unpairedText = collectText(unpairedDom);
    expect(unpairedText).toContain("Sign in with Mnevie");
    expect(unpairedText).not.toContain("Choose Your Profile");

    // 2. Remembered browser shows ONLY remembered profile tiles & RFC 8628 user_code comparison
    const rememberedAuth: WebAuthStatusResponse = {
      ...unpairedAuth,
      pickerProfiles: [{ profileId: "prof_alice", displayName: "Alice", avatarId: "cat" }],
    };
    const pickerDom = withMockDocument(() =>
      views.renderAuthLandingOrPickerView({
        authStatus: rememberedAuth,
        pendingDeviceAuth: {
          ok: true,
          flowId: "flow-1",
          browserChallenge: "ch-1",
          verificationUri: "https://mnevie.com/activate",
          verificationUriComplete: "https://mnevie.com/activate?user_code=WXYZ-1234",
          userCode: "WXYZ-1234",
          expiresAt: "2026-07-15T10:10:00.000Z",
          intervalSec: 5,
        },
        onStartSignIn: onSignIn,
        onCompleteSignInPoll: () => {},
        onRedeemInvitation: () => {},
      }),
    );
    const pickerText = collectText(pickerDom);
    expect(pickerText).toContain("Alice");
    expect(pickerText).toContain("WXYZ-1234");
    const aliceTile = walkTree(pickerDom).find((el) => el.dataset["profileId"] === "prof_alice")!;
    aliceTile.click();
    expect(onSignIn).toHaveBeenCalledWith("prof_alice");

    // 3. Sources view grays out disabled connectors with explanations + supports WhatsApp phone code pairing
    const actions: Array<{ id: string; action: string; payload?: Record<string, unknown> }> = [];
    const connectors: WebConnectorItem[] = [
      {
        manifest: {
          id: "apple-messages",
          direction: "incoming",
          displayName: "Apple Messages",
          subtitle: "iMessage",
          platforms: ["macos"],
          capabilities: { singleUserOnly: true, headlessSupported: false },
        },
        enabled: false,
        available: false,
        unavailableReason: "Apple Messages is disabled in multi-profile family mode.",
        status: "disconnected",
        statusLabel: "Unavailable",
      },
      {
        manifest: {
          id: "whatsapp",
          direction: "incoming",
          displayName: "WhatsApp",
          subtitle: "Linked device",
          platforms: ["macos", "windows", "linux"],
          capabilities: { singleUserOnly: false, headlessSupported: true },
        },
        enabled: true,
        available: true,
        unavailableReason: null,
        status: "connecting",
        statusLabel: "Pairing",
        pairingState: { phonePairingCode: "A1B2-C3D4" },
      },
    ];
    const sourcesDom = withMockDocument(() =>
      views.renderHouseholdSourcesCard({
        connectors,
        onConnectorAction: (id, action, payload) => actions.push({ id, action, payload }),
      }),
    );
    const sourcesText = collectText(sourcesDom);
    expect(sourcesText).toContain("Apple Messages is disabled in multi-profile family mode.");
    expect(sourcesText).toContain("A1B2-C3D4");

    const phoneInput = walkTree(sourcesDom).find(
      (el) => el.dataset["input"] === "whatsapp-phone-number",
    )!;
    phoneInput.fireInput("+15550109999");
    const pairBtn = walkTree(sourcesDom).find(
      (el) => el.dataset["action"] === "whatsapp-pair-phone",
    )!;
    pairBtn.click();
    expect(actions).toContainEqual({
      id: "whatsapp",
      action: "pair_with_phone_code",
      payload: { phoneNumber: "+15550109999" },
    });

    // 4. Browser Organizer handoff shows expected account + shared-browser sign-out hint and NO token in URL
    const handoffDom = withMockDocument(() =>
      views.renderBrowserOrganizerHandoffCard({
        ok: true,
        expectedCanonicalUserId: "user-alice",
        expectedDisplayName: "Alice",
        organizerOrigin: "https://mnevie.com",
        organizerUrl: "https://mnevie.com/",
        tokenPassedInUrl: false,
        sharedBrowserSignOutHint: "Sign out of Mnevie Cloud on shared browsers.",
      }),
    );
    const handoffLink = walkTree(handoffDom).find((el) => el.tagName === "A")!;
    expect(handoffLink.href).toBe("https://mnevie.com/");
    expect(collectText(handoffDom)).toContain("Sign out of Mnevie Cloud on shared browsers.");
  });

  it("renders Overview -> Updates & Diagnostics link and enforces member vs Box Admin role scoping + stale/unavailable sensor labels (MNE-874)", async () => {
    const views = await loadHouseholdViewsModule();

    const ownHealth: WebMeHealthView = {
      overallStatus: "degraded",
      urgentWarnings: [
        {
          code: "tls_cert_expiring",
          severity: "warn",
          title: "LAN HTTPS Certificate Renewal Due",
          summary: "Certificate expires soon.",
        },
      ],
      updatesDiagnosticsTarget: "updates_diagnostics",
      profileRuntime: {
        profileId: "prof_bob",
        state: "running",
        quarantined: false,
        captureFenced: false,
        lastError: null,
      },
      backupOutcome: {
        lastBackupOutcome: "succeeded",
        lastVerifiedBackupAtIso: "2026-07-15T09:00:00.000Z",
      },
      versions: { daemonVersion: "0.2.17", updaterVersion: "0.2.17" },
      updater: {
        status: "up_to_date",
        availableVersion: null,
        lastCheckAtIso: "2026-07-15T09:30:00.000Z",
        lastFailureReport: null,
        maintenanceWindow: null,
      },
      cloudConnectivity: { status: "connected", lastCheckedAtIso: "2026-07-15T10:00:00.000Z" },
      tlsCertificate: {
        enabled: true,
        hostname: "box.mnevie.direct",
        canServe: true,
        expiresAtIso: "2026-08-01T00:00:00.000Z",
        renewalDue: true,
        renewalStatus: "due",
        warning: null,
      },
      hostResources: {
        cpu: { loadRatio: 0.25, coreCount: 4, status: "nominal" },
        memory: { pressure: "nominal", totalBytes: 8 * 1024 ** 3, freeBytes: 4 * 1024 ** 3 },
        disk: {
          freeBytes: 50 * 1024 ** 3,
          totalUsedBytes: 10 * 1024 ** 3,
          captureFenced: false,
          growthBytesPerHour: 1024 ** 2,
          estimatedHoursUntilFence: 500,
          warningCode: null,
        },
        temperatureSensors: [
          { sensorId: "cpu", label: "CPU", celsius: 48.2, status: "ok", sampledAtIso: "2026-07-15T10:00:00.000Z" },
          { sensorId: "ssd", label: "SSD", celsius: null, status: "stale", sampledAtIso: "2026-07-15T07:00:00.000Z" },
          { sensorId: "case", label: "Case", celsius: null, status: "unavailable", sampledAtIso: null },
        ],
      },
    };

    const adminDiagnostics: WebHostDiagnostics = {
      versions: ownHealth.versions,
      updater: ownHealth.updater,
      cloudConnectivity: ownHealth.cloudConnectivity,
      tlsCertificate: ownHealth.tlsCertificate,
      hostResources: ownHealth.hostResources,
      profiles: [
        {
          profileId: "prof_alice",
          displayName: "Alice",
          role: "admin",
          status: "active",
          runtimeState: "running",
          quarantined: false,
          lastBackupOutcome: "succeeded",
          lastVerifiedBackupAtIso: "2026-07-15T09:00:00.000Z",
        },
        {
          profileId: "prof_bob",
          displayName: "Bob",
          role: "member",
          status: "active",
          runtimeState: "running",
          quarantined: false,
          lastBackupOutcome: "failed",
          lastVerifiedBackupAtIso: null,
        },
      ],
    };

    // Overview card has direct link button to Updates & Diagnostics
    const summaryModel = views.buildOverviewHealthSummaryModel({ health: ownHealth });
    expect(summaryModel.updatesDiagnosticsTarget).toBe("updates_diagnostics");
    const onOpenDiag = vi.fn();
    const overviewDom = withMockDocument(() =>
      views.renderOverviewHealthSummaryCard({
        model: summaryModel,
        onOpenUpdatesDiagnostics: onOpenDiag,
      }),
    );
    const diagBtn = walkTree(overviewDom).find(
      (el) => el.dataset["action"] === "open-updates-diagnostics",
    )!;
    diagBtn.click();
    expect(onOpenDiag).toHaveBeenCalledTimes(1);

    // Member role model includes ONLY Bob (never Alice!) + labels stale/unavailable sensors explicitly
    const memberModel = views.buildRoleScopedDiagnosticsModel({
      role: "member",
      ownHealth,
      ownProfile: { profileId: "prof_bob", displayName: "Bob", role: "member" },
      adminDiagnostics,
    });
    expect(memberModel.roleScope).toBe("member");
    expect(memberModel.profiles.map((p) => p.profileId)).toEqual(["prof_bob"]);
    expect(memberModel.temperatureSensors.find((s) => s.sensorId === "ssd")?.displayValue).toContain(
      "Stale",
    );
    expect(memberModel.temperatureSensors.find((s) => s.sensorId === "case")?.displayValue).toContain(
      "Unavailable",
    );

    // Box Admin model sees coarse status for both profiles
    const adminModel = views.buildRoleScopedDiagnosticsModel({
      role: "admin",
      ownHealth,
      ownProfile: { profileId: "prof_alice", displayName: "Alice", role: "admin" },
      adminDiagnostics,
    });
    expect(adminModel.roleScope).toBe("admin");
    expect(adminModel.profiles.map((p) => p.profileId)).toEqual(["prof_alice", "prof_bob"]);

    const panelDom = withMockDocument(() =>
      views.renderUpdatesAndDiagnosticsPanel({ model: adminModel }),
    );
    const panelText = collectText(panelDom);
    expect(panelText).toContain("Stale (sensor reading outdated)");
    expect(panelText).toContain("Unavailable (no thermal sensor reported)");
  });

  it("enforces per-profile Organizer WebContentsView partition isolation, destroys on lock/switch, and clears storage on subject mismatch or deletion", async () => {
    expect(getOrganizerPartitionForProfile("prof_alice")).toBe("persist:mnevie-organizer-prof_alice");
    expect(() => getOrganizerPartitionForProfile("../escape")).toThrow(TypeError);

    const prefs = buildOrganizerWebPreferencesForProfile("prof_alice", "/tmp/preload.cjs");
    expect(prefs.partition).toBe("persist:mnevie-organizer-prof_alice");
    expect(prefs.sandbox).toBe(true);
    expect(prefs.contextIsolation).toBe(true);
    expect(prefs.nodeIntegration).toBe(false);

    const destroyed = vi.fn();
    const clearedPartitions: string[] = [];
    let observedSubject = "user-alice";

    const manager = new PerProfileOrganizerPartitionManager({
      destroyCurrentView: destroyed,
      clearPartitionStorage: async (partition) => {
        clearedPartitions.push(partition);
      },
      verifyCloudSubject: async ({ expectedBoundUserId }) => ({
        matches: observedSubject === expectedBoundUserId,
        observedSubject,
      }),
    });

    manager.setActiveProfile("prof_alice", "user-alice");
    const matchRes = await manager.verifyBeforeShowing("prof_alice", "user-alice");
    expect(matchRes.allowed).toBe(true);
    expect(manager.isSubjectVerifiedForActiveProfile()).toBe(true);

    // Lock/switch destroys Organizer WebContentsView immediately
    manager.onProfileLockedOrSwitched();
    expect(destroyed).toHaveBeenCalledTimes(1);
    expect(manager.getActiveProfileId()).toBeNull();
    expect(manager.isSubjectVerifiedForActiveProfile()).toBe(false);

    // Subject mismatch destroys view AND clears partition storage!
    observedSubject = "user-wrong";
    manager.setActiveProfile("prof_bob", "user-bob");
    const mismatchRes = await manager.verifyBeforeShowing("prof_bob", "user-bob");
    expect(mismatchRes.allowed).toBe(false);
    expect(mismatchRes.clearedOnMismatch).toBe(true);
    expect(clearedPartitions).toContain("persist:mnevie-organizer-prof_bob");

    // Unlink / deletion clears profile partition storage
    await manager.clearPartitionForProfile("prof_alice");
    expect(clearedPartitions).toContain("persist:mnevie-organizer-prof_alice");
  });
});
