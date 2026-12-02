import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BrowserWindow, ipcMain } from "electron";
import type { TextingConnectorServiceHandle } from "../runtime/texting-connector-service.js";
import type { ControlWindowTab } from "./ipc-types.js";

export const CONTROL_WINDOW_WEB_PREFERENCES = {
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  webviewTag: false,
  allowRunningInsecureContent: false,
} as const;

export const CONTROL_WINDOW_IPC_CHANNELS = [
  "txt:get-state",
  "txt:probe-fda",
  "txt:open-fda-settings",
  "txt:request-contacts",
  "txt:open-contacts-settings",
  "txt:skip-contacts",
  "txt:sign-in",
  "txt:takeover-here",
  "txt:set-sync-settings",
  "txt:set-local-filter-mode",
  "txt:toggle-chat-excluded",
  "txt:toggle-chat-attachments",
  "txt:refresh-chats",
  "txt:refresh-policy",
  "txt:pause-capture",
  "txt:resume-capture",
  "txt:disconnect-unlink",
  "txt:check-updates",
  "txt:download-update",
  "txt:quit-install-update",
  "txt:export-diagnostics",
  "txt:open-web-settings",
] as const;

export function isAllowedControlWindowNavigation(
  targetUrl: string,
  appFileUrl: string,
): boolean {
  if (targetUrl === appFileUrl) {
    return true;
  }
  return targetUrl.startsWith(`${appFileUrl}#`);
}

export function resolveControlWindowAssetPaths(): {
  appHtmlPath: string;
  preloadPath: string;
} {
  const candidates = [
    {
      appHtmlPath: fileURLToPath(new URL("./app.html", import.meta.url)),
      preloadPath: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
    },
    {
      appHtmlPath: fileURLToPath(new URL("../../dist/ui/app.html", import.meta.url)),
      preloadPath: fileURLToPath(new URL("../../dist/ui/preload.cjs", import.meta.url)),
    },
  ];
  const found = candidates.find(
    (item) => fs.existsSync(item.appHtmlPath) && fs.existsSync(item.preloadPath),
  );
  return found ?? candidates[0]!;
}

export interface BrowserWindowLike {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
  hide(): void;
  close(): void;
  loadFile(filePath: string): Promise<void>;
  on(event: "close", listener: (event: { preventDefault(): void }) => void): void;
  on(event: "closed" | "focus", listener: () => void): void;
  webContents: {
    setWindowOpenHandler(handler: () => { action: "deny" }): void;
    on(
      event: "will-navigate",
      listener: (event: { preventDefault(): void }, url: string) => void,
    ): void;
    send(channel: string, ...args: unknown[]): void;
  };
}

export interface ControlWindowControllerOptions {
  service: TextingConnectorServiceHandle;
  isQuitting: () => boolean;
  appHtmlPath?: string;
  preloadPath?: string;
  createWindow?: (options: Electron.BrowserWindowConstructorOptions) => BrowserWindowLike;
}

export interface ControlWindowController {
  open(tab?: ControlWindowTab): Promise<void>;
  getWindow(): BrowserWindowLike | null;
  getWebPreferences(): Electron.WebPreferences;
  dispose(): void;
}

export function createControlWindowController(
  options: ControlWindowControllerOptions,
): ControlWindowController {
  const defaults = resolveControlWindowAssetPaths();
  const appHtmlPath = path.resolve(options.appHtmlPath ?? defaults.appHtmlPath);
  const preloadPath = path.resolve(options.preloadPath ?? defaults.preloadPath);
  const appFileUrl = pathToFileURL(appHtmlPath).toString();

  const webPreferences: Electron.WebPreferences = {
    ...CONTROL_WINDOW_WEB_PREFERENCES,
    preload: preloadPath,
  };

  let win: BrowserWindowLike | null = null;
  let disposed = false;

  const sendStateToWindow = (state = options.service.getUiState()): void => {
    if (win && !win.isDestroyed()) {
      win.webContents.send("txt:state", state);
    }
  };

  const unsubscribeState = options.service.onStateChanged((state) => {
    sendStateToWindow(state);
  });

  const registerIpcHandlers = (): void => {
    for (const channel of CONTROL_WINDOW_IPC_CHANNELS) {
      ipcMain.removeHandler(channel);
    }

    ipcMain.handle("txt:get-state", async () => options.service.getUiState());
    ipcMain.handle("txt:probe-fda", async () => await options.service.probeFullDiskAccess());
    ipcMain.handle("txt:open-fda-settings", async () => {
      await options.service.openFullDiskAccessSettings();
    });
    ipcMain.handle(
      "txt:request-contacts",
      async () => await options.service.requestContactsAccess(),
    );
    ipcMain.handle("txt:open-contacts-settings", async () => {
      await options.service.openContactsSettings();
    });
    ipcMain.handle("txt:skip-contacts", async () => await options.service.skipContacts());
    ipcMain.handle("txt:sign-in", async () => await options.service.signInMnevie());
    ipcMain.handle("txt:takeover-here", async () => await options.service.takeOverHere());
    ipcMain.handle(
      "txt:set-sync-settings",
      async (_ev, rawInput: { mode?: unknown; backfillDays?: unknown }) => {
        const mode = rawInput?.mode === "backfill" ? "backfill" : "live";
        const backfillDays =
          typeof rawInput?.backfillDays === "number" ? rawInput.backfillDays : undefined;
        return await options.service.setSyncSettings({ mode, backfillDays });
      },
    );
    ipcMain.handle("txt:set-local-filter-mode", async (_ev, mode: unknown) => {
      if (mode !== "opt_out" && mode !== "opt_in") {
        throw new Error("Invalid filter mode.");
      }
      return await options.service.setLocalFilterMode(mode);
    });
    ipcMain.handle(
      "txt:toggle-chat-excluded",
      async (_ev, externalId: unknown, excluded: unknown) => {
        if (typeof externalId !== "string" || typeof excluded !== "boolean") {
          throw new Error("Invalid chat exclusion arguments.");
        }
        return await options.service.toggleChatExcluded(externalId, excluded);
      },
    );
    ipcMain.handle(
      "txt:toggle-chat-attachments",
      async (_ev, externalId: unknown, enabled: unknown) => {
        if (typeof externalId !== "string" || typeof enabled !== "boolean") {
          throw new Error("Invalid chat attachment arguments.");
        }
        return await options.service.toggleChatAttachments(externalId, enabled);
      },
    );
    ipcMain.handle("txt:refresh-chats", async () => await options.service.refreshChats());
    ipcMain.handle("txt:refresh-policy", async () => await options.service.refreshPolicy());
    ipcMain.handle("txt:pause-capture", async () => await options.service.pauseCapture());
    ipcMain.handle("txt:resume-capture", async () => await options.service.resumeCapture());
    ipcMain.handle(
      "txt:disconnect-unlink",
      async () => await options.service.disconnectAndUnlink(),
    );
    ipcMain.handle("txt:check-updates", async () => await options.service.checkForUpdates());
    ipcMain.handle(
      "txt:download-update",
      async () => await options.service.downloadAndInstallUpdate(),
    );
    ipcMain.handle("txt:quit-install-update", async () => {
      options.service.quitAndInstallUpdate();
    });
    ipcMain.handle(
      "txt:export-diagnostics",
      async () => await options.service.exportDiagnostics(),
    );
    ipcMain.handle("txt:open-web-settings", async () => {
      await options.service.openWebChannelSettings();
    });
  };

  registerIpcHandlers();

  const createBrowserWindow =
    options.createWindow ??
    ((bwOptions) => new BrowserWindow(bwOptions) as unknown as BrowserWindowLike);

  const open = async (tab?: ControlWindowTab): Promise<void> => {
    if (disposed) return;

    if (!win || win.isDestroyed()) {
      win = createBrowserWindow({
        title: "Mnevie Texting Connector",
        width: 840,
        height: 740,
        minWidth: 680,
        minHeight: 580,
        show: false,
        webPreferences,
      });

      win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      win.webContents.on("will-navigate", (event, targetUrl) => {
        if (!isAllowedControlWindowNavigation(targetUrl, appFileUrl)) {
          event.preventDefault();
        }
      });
      win.on("focus", () => {
        if (options.service.getUiState().fdaStatus !== "granted") {
          void options.service.probeFullDiskAccess().catch(() => {});
        }
      });
      win.on("close", (event) => {
        if (!options.isQuitting()) {
          event.preventDefault();
          win?.hide();
        }
      });
      win.on("closed", () => {
        win = null;
      });

      await win.loadFile(appHtmlPath);
    }

    if (win.isMinimized()) {
      win.restore();
    }
    win.show();
    win.focus();
    sendStateToWindow();
    if (tab) {
      win.webContents.send("txt:navigate-tab", tab);
    }
  };

  return {
    open,
    getWindow: () => win,
    getWebPreferences: () => ({ ...webPreferences }),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      unsubscribeState();
      for (const channel of CONTROL_WINDOW_IPC_CHANNELS) {
        ipcMain.removeHandler(channel);
      }
      if (win && !win.isDestroyed()) {
        win.close();
      }
      win = null;
    },
  };
}
