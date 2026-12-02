import type {
  ControlWindowTab,
  FdaStatus,
  MnevieTextingBridge,
  TextingControlUiState,
} from "./ipc-types.js";

declare global {
  interface Window {
    mnevieTexting: MnevieTextingBridge;
  }
}

const api = window.mnevieTexting;

const STATUS_TEXT: Record<TextingControlUiState["shellStatus"], string> = {
  connected: "Connected",
  reconnecting: "Reconnecting",
  requires_reconnect: "Attention Needed",
  paused: "Paused",
  disconnected: "Disconnected",
  update_required: "Update Required",
  takeover_displaced: "Active on another computer",
};

const FDA_STATUS_TEXT: Record<FdaStatus, string> = {
  granted: "Granted",
  full_disk_access_denied: "Full Disk Access Needed",
  chat_db_not_found: "Messages DB Not Found",
  chat_db_invalid: "Invalid Messages DB",
  database_busy: "Database Busy",
  database_corrupt: "Database Corrupt",
  unknown: "Checking…",
};

let currentState: TextingControlUiState | null = null;
let activeTab: ControlWindowTab = "overview";
let lastDiagnosticsJson = "";

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Missing DOM element #${id}`);
  }
  return el as T;
}

function showTab(tab: ControlWindowTab): void {
  activeTab = tab;
  document.querySelectorAll<HTMLButtonElement>(".tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === tab);
  });
  (["overview", "onboarding", "chats", "diagnostics"] as const).forEach((name) => {
    byId(`panel-${name}`).classList.toggle("hidden", name !== tab);
  });
}

function renderChats(state: TextingControlUiState): void {
  const listEl = byId<HTMLDivElement>("chat-list");
  const query = byId<HTMLInputElement>("input-chat-search").value.trim().toLowerCase();
  listEl.textContent = "";

  const filtered = state.chats.filter((chat) => {
    if (!query) return true;
    const title = (chat.title ?? "").toLowerCase();
    return title.includes(query) || chat.externalId.toLowerCase().includes(query);
  });

  if (filtered.length === 0) {
    const empty = document.createElement("div");
    empty.className = "sub";
    empty.textContent =
      state.chats.length === 0
        ? state.fdaStatus === "granted"
          ? "No chats discovered yet. Click Refresh Chats to load conversations."
          : "Grant Full Disk Access to discover your Apple Messages conversations."
        : "No chats match the current search filter.";
    listEl.appendChild(empty);
    return;
  }

  for (const chat of filtered) {
    const item = document.createElement("div");
    item.className = `chat-item${chat.effectiveExcluded ? " excluded" : ""}`;

    const meta = document.createElement("div");
    meta.className = "chat-meta";

    const title = document.createElement("div");
    title.className = "chat-title";
    title.textContent = chat.title || chat.externalId;

    const sub = document.createElement("div");
    sub.className = "chat-sub";
    const flags: string[] = [chat.type, chat.externalId];
    if (chat.serverExcluded) flags.push("excluded on server");
    else if (chat.localExcluded) flags.push("excluded locally");
    if (chat.effectiveAttachmentsEnabled) flags.push("attachments ON");
    sub.textContent = flags.join(" · ");

    meta.appendChild(title);
    meta.appendChild(sub);

    const controls = document.createElement("div");
    controls.className = "chat-controls";

    const excludeLabel = document.createElement("label");
    excludeLabel.className = "row";
    excludeLabel.style.gap = "5px";
    const excludeChk = document.createElement("input");
    excludeChk.type = "checkbox";
    excludeChk.checked = chat.localExcluded;
    excludeChk.addEventListener("change", () => {
      void runAction(() => api.toggleChatExcluded(chat.externalId, excludeChk.checked));
    });
    const excludeSpan = document.createElement("span");
    excludeSpan.textContent = "Exclude";
    excludeLabel.appendChild(excludeChk);
    excludeLabel.appendChild(excludeSpan);

    const attachLabel = document.createElement("label");
    attachLabel.className = "row";
    attachLabel.style.gap = "5px";
    const attachChk = document.createElement("input");
    attachChk.type = "checkbox";
    attachChk.checked = chat.effectiveAttachmentsEnabled;
    attachChk.disabled = chat.effectiveExcluded;
    attachChk.addEventListener("change", () => {
      void runAction(() => api.toggleChatAttachments(chat.externalId, attachChk.checked));
    });
    const attachSpan = document.createElement("span");
    attachSpan.textContent = "Read attachments";
    attachLabel.appendChild(attachChk);
    attachLabel.appendChild(attachSpan);

    controls.appendChild(excludeLabel);
    controls.appendChild(attachLabel);
    item.appendChild(meta);
    item.appendChild(controls);
    listEl.appendChild(item);
  }
}

function renderContactsSummary(state: TextingControlUiState): string {
  if (state.contactsSkipped || state.contactsStatus === "skipped") {
    return "Handle-only (Skipped)";
  }
  if (state.contactsStatus === "authorized") {
    return `Granted (${state.contactsCount})`;
  }
  if (state.contactsStatus === "denied") return "Denied (Handle-only)";
  if (state.contactsStatus === "restricted") return "Restricted (Handle-only)";
  if (state.contactsStatus === "unavailable") return "Unavailable (Handle-only)";
  return "Optional — Not Requested";
}

function renderState(state: TextingControlUiState): void {
  currentState = state;

  byId("header-sub").textContent = `v${state.clientVersion} · Installation ${
    state.installationId ?? "unregistered"
  } (gen ${state.generation}) · Mac ${state.deviceKey.slice(0, 8)}`;

  const badge = byId("status-badge");
  badge.dataset.status = state.shellStatus;
  badge.textContent = STATUS_TEXT[state.shellStatus];

  byId("takeover-banner").classList.toggle("hidden", !state.takeoverDisplaced);

  const showUpdateBanner =
    state.shellStatus === "update_required" || Boolean(state.updateRequiredMinVersion);
  byId("update-banner").classList.toggle("hidden", !showUpdateBanner);
  if (showUpdateBanner && state.updateRequiredMinVersion) {
    byId("update-banner-title").textContent =
      `Update Required (minimum v${state.updateRequiredMinVersion})`;
  }

  byId("schema-banner").classList.toggle("hidden", state.schemaSupported);
  if (!state.schemaSupported) {
    byId("schema-banner-body").textContent = state.schemaErrorReason
      ? `Messages database schema unsupported: ${state.schemaErrorReason}. Check for connector updates to resume safely.`
      : "Messages database schema unsupported. Capture was automatically paused to prevent data corruption.";
  }

  byId("fda-overview-banner").classList.toggle(
    "hidden",
    state.fdaStatus === "granted" || state.wiped || state.takeoverDisplaced,
  );

  byId("offline-nudge-banner").classList.toggle("hidden", !state.offlineNudgeActive);
  if (state.offlineNudgeActive) {
    const hours = Math.floor(state.offlineDurationSec / 3600);
    byId("offline-nudge-body").textContent =
      `Messages capture has been inactive for ${hours} hours. Check Full Disk Access or Mnevie sign-in.`;
  }

  const errBanner = byId("error-banner");
  if (
    state.lastError &&
    !state.takeoverDisplaced &&
    state.lastError !== "schema_unsupported" &&
    state.lastError !== "full_disk_access_denied"
  ) {
    errBanner.textContent = `Notice: ${state.lastError}`;
    errBanner.classList.remove("hidden");
  } else {
    errBanner.classList.add("hidden");
  }

  // Overview metrics
  byId("m-auth").textContent = state.authState;
  byId("m-account").textContent = state.accountLabel ?? "Handle / Local";
  byId("m-fda").textContent = FDA_STATUS_TEXT[state.fdaStatus];
  byId("m-contacts").textContent = renderContactsSummary(state);
  byId("m-device-key").textContent = state.deviceKey;
  byId("m-last-seen").textContent = state.lastSeenAtIso
    ? new Date(state.lastSeenAtIso).toLocaleString()
    : "Never";
  byId("m-queued").textContent = `${state.queuedEvents} (${state.queueAgeSec}s oldest)`;

  const signInBtn = byId<HTMLButtonElement>("btn-signin-mnevie");
  signInBtn.disabled = state.takeoverDisplaced;
  signInBtn.textContent =
    state.authState === "authenticated" ? "Re-authenticate Mnevie" : "Sign in to Mnevie";

  const controlsUnavailable = state.wiped || state.takeoverDisplaced;
  const pauseBtn = byId<HTMLButtonElement>("btn-pause-resume");
  pauseBtn.disabled = controlsUnavailable;
  pauseBtn.textContent = state.syncSettings.localCapturePaused ? "Resume Sync" : "Pause Sync";

  byId<HTMLButtonElement>("btn-disconnect-ask").disabled = controlsUnavailable;

  // Onboarding: FDA
  const fdaBadge = byId("fda-badge");
  fdaBadge.dataset.status = state.fdaStatus;
  fdaBadge.textContent = FDA_STATUS_TEXT[state.fdaStatus];
  byId("fda-detail").textContent =
    state.fdaStatus === "granted"
      ? `Messages database verified (${state.schemaFamily ?? "supported"} schema).`
      : state.fdaStatus === "chat_db_not_found"
        ? "Messages database (~/Library/Messages/chat.db) was not found. Open Apple Messages at least once."
        : "Full Disk Access is not granted yet. Click Open System Settings above, enable Mnevie Texting Connector, and return here.";

  // Onboarding: Contacts
  const contactsBadge = byId("contacts-badge");
  contactsBadge.dataset.status = state.contactsSkipped ? "skipped" : state.contactsStatus;
  contactsBadge.textContent = renderContactsSummary(state);
  byId("contacts-detail").textContent =
    state.contactsStatus === "authorized"
      ? `${state.contactsCount} contacts loaded locally for display name enrichment.`
      : state.contactsSkipped
        ? "Running in handle-only mode. You can grant Contacts access anytime."
        : state.contactsStatus === "denied" || state.contactsStatus === "restricted"
          ? "Contacts access is denied in System Settings. Operating in handle-only mode."
          : "Contacts access has not been granted. Messages still sync cleanly using handles.";

  byId<HTMLButtonElement>("btn-request-contacts").disabled =
    controlsUnavailable || state.contactsStatus === "authorized";
  byId<HTMLButtonElement>("btn-open-contacts-settings").classList.toggle(
    "hidden",
    state.contactsStatus !== "denied" && state.contactsStatus !== "restricted",
  );
  byId<HTMLButtonElement>("btn-skip-contacts").disabled = controlsUnavailable;

  // Catch-Up Window
  byId<HTMLInputElement>("radio-sync-live").checked = state.syncSettings.mode === "live";
  byId<HTMLInputElement>("radio-sync-backfill").checked = state.syncSettings.mode === "backfill";
  byId<HTMLSelectElement>("select-backfill-days").value = String(state.syncSettings.backfillDays);
  byId<HTMLButtonElement>("btn-save-sync-settings").disabled = controlsUnavailable;

  // Chats & Filters
  byId<HTMLSelectElement>("select-local-filter-mode").value = state.localFilterMode;
  byId("policy-sync-meta").textContent = `Server filter mode: ${
    state.serverFilterMode ?? "not synced"
  } · Last policy sync: ${
    state.lastPolicySyncAtIso ? new Date(state.lastPolicySyncAtIso).toLocaleTimeString() : "never"
  }`;
  renderChats(state);

  // Updates
  const up = state.updaterStatus;
  byId("updater-status-text").textContent = `Updater: ${up.state}${
    up.version ? ` (v${up.version})` : ""
  }${up.message ? ` — ${up.message}` : ""}`;
  byId("btn-download-update").classList.toggle("hidden", up.state !== "available");
  byId("btn-quit-install-update").classList.toggle("hidden", up.state !== "downloaded");
}

async function runAction(fn: () => Promise<TextingControlUiState>): Promise<void> {
  try {
    const next = await fn();
    renderState(next);
  } catch (err) {
    const errBanner = byId("error-banner");
    errBanner.textContent = err instanceof Error ? err.message : String(err);
    errBanner.classList.remove("hidden");
  }
}

function wireEvents(): void {
  document.querySelectorAll<HTMLButtonElement>(".tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.tab as ControlWindowTab | undefined;
      if (tab) showTab(tab);
    });
  });

  byId("btn-takeover-here").addEventListener("click", () => {
    void runAction(() => api.takeOverHere());
  });
  byId("btn-banner-download-update").addEventListener("click", () => {
    void runAction(() => api.downloadAndInstallUpdate());
  });
  byId("btn-schema-check-updates").addEventListener("click", () => {
    showTab("diagnostics");
    void runAction(() => api.checkForUpdates());
  });

  byId("btn-overview-open-fda").addEventListener("click", () => {
    void api.openFullDiskAccessSettings();
  });
  byId("btn-overview-recheck-fda").addEventListener("click", () => {
    void runAction(() => api.probeFullDiskAccess());
  });
  byId("btn-overview-goto-onboarding").addEventListener("click", () => {
    showTab("onboarding");
  });

  byId("btn-open-fda-settings").addEventListener("click", () => {
    void api.openFullDiskAccessSettings();
  });
  byId("btn-recheck-fda").addEventListener("click", () => {
    void runAction(() => api.probeFullDiskAccess());
  });

  byId("btn-request-contacts").addEventListener("click", () => {
    void runAction(() => api.requestContactsAccess());
  });
  byId("btn-open-contacts-settings").addEventListener("click", () => {
    void api.openContactsSettings();
  });
  byId("btn-skip-contacts").addEventListener("click", () => {
    void runAction(() => api.skipContacts());
  });

  byId("btn-signin-mnevie").addEventListener("click", () => {
    void runAction(() => api.signInMnevie());
  });
  byId("btn-pause-resume").addEventListener("click", () => {
    if (currentState?.syncSettings.localCapturePaused) {
      void runAction(() => api.resumeCapture());
    } else {
      void runAction(() => api.pauseCapture());
    }
  });

  byId("btn-disconnect-ask").addEventListener("click", () => {
    byId("disconnect-confirm-box").classList.remove("hidden");
  });
  byId("btn-disconnect-cancel").addEventListener("click", () => {
    byId("disconnect-confirm-box").classList.add("hidden");
  });
  byId("btn-disconnect-confirm").addEventListener("click", () => {
    byId("disconnect-confirm-box").classList.add("hidden");
    void runAction(() => api.disconnectAndUnlink());
  });

  byId("btn-save-sync-settings").addEventListener("click", () => {
    const mode = byId<HTMLInputElement>("radio-sync-backfill").checked ? "backfill" : "live";
    const backfillDays = Number(byId<HTMLSelectElement>("select-backfill-days").value);
    void runAction(() => api.setSyncSettings({ mode, backfillDays }));
  });

  byId("input-chat-search").addEventListener("input", () => {
    if (currentState) renderChats(currentState);
  });
  byId("select-local-filter-mode").addEventListener("change", () => {
    const val = byId<HTMLSelectElement>("select-local-filter-mode").value as "opt_out" | "opt_in";
    void runAction(() => api.setLocalFilterMode(val));
  });
  byId("btn-refresh-chats").addEventListener("click", () => {
    void runAction(() => api.refreshChats());
  });
  byId("btn-refresh-policy").addEventListener("click", () => {
    void runAction(() => api.refreshPolicy());
  });
  byId("btn-open-web-settings").addEventListener("click", () => {
    void api.openWebChannelSettings();
  });

  byId("btn-check-updates").addEventListener("click", () => {
    void runAction(() => api.checkForUpdates());
  });
  byId("btn-download-update").addEventListener("click", () => {
    void runAction(() => api.downloadAndInstallUpdate());
  });
  byId("btn-quit-install-update").addEventListener("click", () => {
    void api.quitAndInstallUpdate();
  });

  byId("btn-export-diagnostics").addEventListener("click", () => {
    void (async () => {
      try {
        const res = await api.exportDiagnostics();
        lastDiagnosticsJson = JSON.stringify(res.snapshot, null, 2);
        byId("diagnostics-file-path").textContent = `Saved to: ${res.filePath}`;
        byId("diagnostics-preview").textContent = lastDiagnosticsJson;
        byId<HTMLButtonElement>("btn-copy-diagnostics").disabled = false;
      } catch (err) {
        const errBanner = byId("error-banner");
        errBanner.textContent = err instanceof Error ? err.message : String(err);
        errBanner.classList.remove("hidden");
      }
    })();
  });
  byId("btn-copy-diagnostics").addEventListener("click", () => {
    if (!lastDiagnosticsJson) return;
    void navigator.clipboard.writeText(lastDiagnosticsJson);
  });

  api.onStateChanged((state) => {
    renderState(state);
  });
  api.onNavigateTab((tab) => {
    showTab(tab);
  });
}

wireEvents();
showTab(activeTab);
void api.getState().then(renderState);
