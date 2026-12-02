import { contextBridge, ipcRenderer } from "electron";
import type {
  ControlWindowTab,
  ExportDiagnosticsResult,
  MnevieTextingBridge,
  TextingControlUiState,
} from "./ipc-types.js";

const bridge: MnevieTextingBridge = {
  getState: () => ipcRenderer.invoke("txt:get-state") as Promise<TextingControlUiState>,
  onStateChanged: (listener) => {
    const wrapped = (_event: unknown, state: TextingControlUiState) => {
      listener(state);
    };
    ipcRenderer.on("txt:state", wrapped);
    return () => {
      ipcRenderer.off("txt:state", wrapped);
    };
  },
  onNavigateTab: (listener) => {
    const wrapped = (_event: unknown, tab: ControlWindowTab) => {
      listener(tab);
    };
    ipcRenderer.on("txt:navigate-tab", wrapped);
    return () => {
      ipcRenderer.off("txt:navigate-tab", wrapped);
    };
  },
  probeFullDiskAccess: () =>
    ipcRenderer.invoke("txt:probe-fda") as Promise<TextingControlUiState>,
  openFullDiskAccessSettings: () =>
    ipcRenderer.invoke("txt:open-fda-settings") as Promise<void>,
  requestContactsAccess: () =>
    ipcRenderer.invoke("txt:request-contacts") as Promise<TextingControlUiState>,
  openContactsSettings: () =>
    ipcRenderer.invoke("txt:open-contacts-settings") as Promise<void>,
  skipContacts: () => ipcRenderer.invoke("txt:skip-contacts") as Promise<TextingControlUiState>,
  signInMnevie: () => ipcRenderer.invoke("txt:sign-in") as Promise<TextingControlUiState>,
  takeOverHere: () => ipcRenderer.invoke("txt:takeover-here") as Promise<TextingControlUiState>,
  setSyncSettings: (input) =>
    ipcRenderer.invoke("txt:set-sync-settings", input) as Promise<TextingControlUiState>,
  setLocalFilterMode: (filterMode) =>
    ipcRenderer.invoke("txt:set-local-filter-mode", filterMode) as Promise<TextingControlUiState>,
  toggleChatExcluded: (externalId, excluded) =>
    ipcRenderer.invoke(
      "txt:toggle-chat-excluded",
      externalId,
      excluded,
    ) as Promise<TextingControlUiState>,
  toggleChatAttachments: (externalId, enabled) =>
    ipcRenderer.invoke(
      "txt:toggle-chat-attachments",
      externalId,
      enabled,
    ) as Promise<TextingControlUiState>,
  refreshChats: () => ipcRenderer.invoke("txt:refresh-chats") as Promise<TextingControlUiState>,
  refreshPolicy: () => ipcRenderer.invoke("txt:refresh-policy") as Promise<TextingControlUiState>,
  pauseCapture: () => ipcRenderer.invoke("txt:pause-capture") as Promise<TextingControlUiState>,
  resumeCapture: () => ipcRenderer.invoke("txt:resume-capture") as Promise<TextingControlUiState>,
  disconnectAndUnlink: () =>
    ipcRenderer.invoke("txt:disconnect-unlink") as Promise<TextingControlUiState>,
  checkForUpdates: () =>
    ipcRenderer.invoke("txt:check-updates") as Promise<TextingControlUiState>,
  downloadAndInstallUpdate: () =>
    ipcRenderer.invoke("txt:download-update") as Promise<TextingControlUiState>,
  quitAndInstallUpdate: () =>
    ipcRenderer.invoke("txt:quit-install-update") as Promise<void>,
  exportDiagnostics: () =>
    ipcRenderer.invoke("txt:export-diagnostics") as Promise<ExportDiagnosticsResult>,
  openWebChannelSettings: () =>
    ipcRenderer.invoke("txt:open-web-settings") as Promise<void>,
};

contextBridge.exposeInMainWorld("mnevieTexting", bridge);
