import { app, BrowserWindow, ipcMain, dialog, shell, protocol } from "electron";
import * as fs from "fs/promises";
import { createReadStream } from "fs";
import * as path from "path";
import { pathToFileURL } from "url";
import type { Job, Transcript, Settings, PickedFile } from "./types";

// Give the renderer/worker much more V8 heap so long audio buffers and
// Whisper inference don't OOM on multi-hour videos.
app.commandLine.appendSwitch("js-flags", "--max-old-space-size=8192");

// Register custom scheme as standard so URL parsing + range requests work.
// Must run BEFORE app.ready.
protocol.registerSchemesAsPrivileged([
  { scheme: "media", privileges: { standard: true, supportFetchAPI: true, stream: true, bypassCSP: true, secure: true } },
]);

const userDataDir = () => app.getPath("userData");
const jobsFile = () => path.join(userDataDir(), "jobs.json");
const transcriptsDir = () => path.join(userDataDir(), "transcripts");
const settingsFile = () => path.join(userDataDir(), "settings.json");

const MEDIA_EXTS = [
  "mp4","mov","mkv","webm","avi","m4v",
  "mp3","wav","m4a","flac","ogg","opus","aac",
];

async function createWindow() {
  const win = new BrowserWindow({
    width: 1320,
    height: 840,
    minWidth: 900,
    minHeight: 600,
    title: "Ray",
    backgroundColor: "#1a1a1a",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });

  await win.loadFile(path.join(__dirname, "..", "index.html"));
}

app.whenReady().then(() => {
  // Register a safe protocol to stream local media files into <video>/<audio>.
  // Using file:// directly is blocked by webSecurity; we proxy through "media://"
  protocol.handle("media", async (request) => {
    const url = new URL(request.url);
    // pathname looks like "/<encoded-windows-path-with-forward-slashes>"
    let filePath = decodeURIComponent(url.pathname.replace(/^\//, ""));
    // Restore Windows-style separators
    if (process.platform === "win32") filePath = filePath.replace(/\//g, "\\");
    try {
      const stat = await fs.stat(filePath);
      const range = request.headers.get("range");
      const stream = range
        ? createReadStream(filePath, parseRange(range, stat.size))
        : createReadStream(filePath);
      const headers: Record<string, string> = {
        "Content-Type": guessMime(filePath),
        "Accept-Ranges": "bytes",
      };
      if (range) {
        const { start, end } = parseRange(range, stat.size);
        headers["Content-Range"] = `bytes ${start}-${end}/${stat.size}`;
        headers["Content-Length"] = String(end - start + 1);
        return new Response(stream as any, { status: 206, headers });
      }
      headers["Content-Length"] = String(stat.size);
      return new Response(stream as any, { status: 200, headers });
    } catch (err: any) {
      return new Response(`Not found: ${err.message}`, { status: 404 });
    }
  });

  createWindow();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

function parseRange(range: string, size: number): { start: number; end: number } {
  const m = range.match(/bytes=(\d*)-(\d*)/);
  if (!m) return { start: 0, end: size - 1 };
  const start = m[1] ? parseInt(m[1], 10) : 0;
  const end = m[2] ? parseInt(m[2], 10) : size - 1;
  return { start, end: Math.min(end, size - 1) };
}

function guessMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase().slice(1);
  const map: Record<string, string> = {
    mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime",
    webm: "video/webm", mkv: "video/x-matroska", avi: "video/x-msvideo",
    mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4",
    flac: "audio/flac", ogg: "audio/ogg", opus: "audio/opus", aac: "audio/aac",
  };
  return map[ext] ?? "application/octet-stream";
}

// ============ IPC ============

ipcMain.handle("pick-files", async (): Promise<PickedFile[]> => {
  const r = await dialog.showOpenDialog({
    title: "Pick audio or video",
    filters: [{ name: "Media", extensions: MEDIA_EXTS }],
    properties: ["openFile", "multiSelections"],
  });
  if (r.canceled) return [];
  return Promise.all(r.filePaths.map(async (p): Promise<PickedFile> => {
    const stat = await fs.stat(p);
    return { filePath: p, fileName: path.basename(p), size: stat.size };
  }));
});

ipcMain.handle("pick-folder", async (): Promise<{ root: string; files: PickedFile[] }> => {
  const r = await dialog.showOpenDialog({
    title: "Pick a folder — all media files inside (recursive) will be queued",
    properties: ["openDirectory"],
  });
  if (r.canceled || !r.filePaths.length) return { root: "", files: [] };
  const root = r.filePaths[0];
  const files: PickedFile[] = [];
  await walkDir(root, files);
  return { root, files };
});

async function walkDir(dir: string, out: PickedFile[]): Promise<void> {
  let entries: import("fs").Dirent[];
  try { entries = await fs.readdir(dir, { withFileTypes: true }); }
  catch { return; }
  for (const e of entries) {
    const fullPath = path.join(dir, e.name);
    if (e.isDirectory()) {
      // Skip noisy / heavy junk dirs
      if (["node_modules", ".git", ".cache", "$RECYCLE.BIN", "System Volume Information"].includes(e.name)) continue;
      await walkDir(fullPath, out);
    } else if (e.isFile()) {
      const ext = path.extname(e.name).toLowerCase().slice(1);
      if (MEDIA_EXTS.includes(ext)) {
        try {
          const stat = await fs.stat(fullPath);
          out.push({ filePath: fullPath, fileName: e.name, size: stat.size });
        } catch { /* skip inaccessible */ }
      }
    }
  }
}

ipcMain.handle("resolve-dropped-paths", async (_, items: { name: string; path: string }[]): Promise<PickedFile[]> => {
  const out: PickedFile[] = [];
  for (const it of items) {
    try {
      const stat = await fs.stat(it.path);
      if (stat.isFile()) {
        out.push({ filePath: it.path, fileName: it.name, size: stat.size });
      }
    } catch {}
  }
  return out;
});

ipcMain.handle("read-file", async (_, filePath: string): Promise<ArrayBuffer> => {
  const buf = await fs.readFile(filePath);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
});

ipcMain.handle("file-url", async (_, filePath: string): Promise<string> => {
  const norm = filePath.replace(/\\/g, "/");
  return `media://local/${encodeURIComponent(norm).replace(/%2F/gi, "/")}`;
});

ipcMain.handle("jobs-load", async (): Promise<Job[]> => {
  try { return JSON.parse(await fs.readFile(jobsFile(), "utf8")); }
  catch { return []; }
});

ipcMain.handle("jobs-save", async (_, jobs: Job[]) => {
  await fs.mkdir(path.dirname(jobsFile()), { recursive: true });
  await fs.writeFile(jobsFile(), JSON.stringify(jobs, null, 2));
});

ipcMain.handle("transcript-save", async (_, jobId: string, t: Transcript) => {
  await fs.mkdir(transcriptsDir(), { recursive: true });
  await fs.writeFile(path.join(transcriptsDir(), `${jobId}.json`), JSON.stringify(t, null, 2));
});

ipcMain.handle("transcript-load", async (_, jobId: string): Promise<Transcript | null> => {
  try { return JSON.parse(await fs.readFile(path.join(transcriptsDir(), `${jobId}.json`), "utf8")); }
  catch { return null; }
});

ipcMain.handle("transcript-delete", async (_, jobId: string) => {
  try { await fs.unlink(path.join(transcriptsDir(), `${jobId}.json`)); } catch {}
});

ipcMain.handle("settings-load", async (): Promise<Settings | null> => {
  try { return JSON.parse(await fs.readFile(settingsFile(), "utf8")); }
  catch { return null; }
});

ipcMain.handle("settings-save", async (_, s: Settings) => {
  await fs.writeFile(settingsFile(), JSON.stringify(s, null, 2));
});

ipcMain.handle("pick-dir", async (): Promise<string | null> => {
  const r = await dialog.showOpenDialog({
    title: "Pick output folder for transcripts",
    properties: ["openDirectory", "createDirectory"],
  });
  if (r.canceled || !r.filePaths.length) return null;
  return r.filePaths[0];
});

ipcMain.handle("bulk-write", async (_, filePath: string, content: string): Promise<string> => {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
  return filePath;
});

ipcMain.handle("export-save", async (_, defaultName: string, content: string) => {
  const ext = path.extname(defaultName).slice(1);
  const r = await dialog.showSaveDialog({
    defaultPath: defaultName,
    filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
  });
  if (r.canceled || !r.filePath) return null;
  await fs.writeFile(r.filePath, content, "utf8");
  return r.filePath;
});

ipcMain.handle("show-item-in-folder", async (_, filePath: string) => {
  shell.showItemInFolder(filePath);
});

ipcMain.handle("user-data-dir", async () => userDataDir());
