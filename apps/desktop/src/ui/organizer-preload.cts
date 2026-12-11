import { contextBridge, ipcRenderer } from "electron";
import type { DesktopEmbeddedOrganizerBridge } from "./ipc-types.js";

/**
 * Minimal, strictly allowlisted bridge exposed only to the isolated
 * Cloud Organizer WebContentsView. Never exposes Brain Vault or Connector IPC.
 */
const organizerBridge: DesktopEmbeddedOrganizerBridge = {
  isDesktopEmbedded: true,
  openBrainView: (options) =>
    ipcRenderer.invoke("mc:organizer-bridge:open-brain", options) as Promise<void>,
  setUnreadCount: (count: number) => {
    ipcRenderer.send("mc:organizer-bridge:unread-count", count);
  },
};

contextBridge.exposeInMainWorld("mnevieDesktop", organizerBridge);
