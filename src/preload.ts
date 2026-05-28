import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { Job, Transcript, Settings, PickedFile } from "./types";

console.log("[preload] loaded, webUtils:", typeof webUtils, typeof webUtils?.getPathForFile);

const dropHandlers: ((paths: string[]) => void)[] = [];

// Capture-phase so this runs BEFORE renderer's own handlers and any default
// navigation behavior. Always preventDefault.
window.addEventListener("dragover", (e) => {
  if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
}, true);

window.addEventListener("drop", (e) => {
  console.log("[preload] drop fired, files:", e.dataTransfer?.files?.length);
  if (!e.dataTransfer?.files?.length) return;
  e.preventDefault();
  const paths: string[] = [];
  for (let i = 0; i < e.dataTransfer.files.length; i++) {
    const f = e.dataTransfer.files[i];
    try {
      const p = webUtils.getPathForFile(f);
      console.log("[preload] resolved:", f.name, "→", p);
      if (p) paths.push(p);
    } catch (err) {
      console.error("[preload] getPathForFile failed:", err);
    }
  }
  if (!paths.length) {
    console.warn("[preload] no paths resolved from drop");
    return;
  }
  for (const h of dropHandlers) {
    try { h(paths); } catch (err) { console.error("[preload] handler threw", err); }
  }
}, true);

contextBridge.exposeInMainWorld("api", {
  pickFiles: (): Promise<PickedFile[]> => ipcRenderer.invoke("pick-files"),
  pickFolder: (): Promise<{ root: string; files: PickedFile[] }> => ipcRenderer.invoke("pick-folder"),
  resolveDropped: (items: { name: string; path: string }[]): Promise<PickedFile[]> =>
    ipcRenderer.invoke("resolve-dropped-paths", items),
  readFile: (filePath: string): Promise<ArrayBuffer> =>
    ipcRenderer.invoke("read-file", filePath),
  fileUrl: (filePath: string): Promise<string> =>
    ipcRenderer.invoke("file-url", filePath),
  jobsLoad: (): Promise<Job[]> => ipcRenderer.invoke("jobs-load"),
  jobsSave: (jobs: Job[]): Promise<void> => ipcRenderer.invoke("jobs-save", jobs),
  transcriptSave: (jobId: string, t: Transcript): Promise<void> =>
    ipcRenderer.invoke("transcript-save", jobId, t),
  transcriptLoad: (jobId: string): Promise<Transcript | null> =>
    ipcRenderer.invoke("transcript-load", jobId),
  transcriptDelete: (jobId: string): Promise<void> =>
    ipcRenderer.invoke("transcript-delete", jobId),
  settingsLoad: (): Promise<Settings | null> => ipcRenderer.invoke("settings-load"),
  settingsSave: (s: Settings): Promise<void> => ipcRenderer.invoke("settings-save", s),
  exportSave: (defaultName: string, content: string): Promise<string | null> =>
    ipcRenderer.invoke("export-save", defaultName, content),
  pickDir: (): Promise<string | null> => ipcRenderer.invoke("pick-dir"),
  bulkWrite: (filePath: string, content: string): Promise<string> =>
    ipcRenderer.invoke("bulk-write", filePath, content),
  showItemInFolder: (p: string): Promise<void> =>
    ipcRenderer.invoke("show-item-in-folder", p),
  onFilesDropped: (handler: (paths: string[]) => void) => {
    console.log("[preload] subscribed to onFilesDropped");
    dropHandlers.push(handler);
  },
});

console.log("[preload] api exposed");
