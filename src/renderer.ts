import type { Job, JobStatus, Transcript, Segment, Settings, PickedFile } from "./types";

declare global {
  interface Window {
    api: {
      pickFiles: () => Promise<PickedFile[]>;
      pickFolder: () => Promise<{ root: string; files: PickedFile[] }>;
      resolveDropped: (items: { name: string; path: string }[]) => Promise<PickedFile[]>;
      readFile: (filePath: string) => Promise<ArrayBuffer>;
      fileUrl: (filePath: string) => Promise<string>;
      jobsLoad: () => Promise<Job[]>;
      jobsSave: (jobs: Job[]) => Promise<void>;
      transcriptSave: (jobId: string, t: Transcript) => Promise<void>;
      transcriptLoad: (jobId: string) => Promise<Transcript | null>;
      transcriptDelete: (jobId: string) => Promise<void>;
      settingsLoad: () => Promise<Settings | null>;
      settingsSave: (s: Settings) => Promise<void>;
      exportSave: (defaultName: string, content: string) => Promise<string | null>;
      pickDir: () => Promise<string | null>;
      bulkWrite: (filePath: string, content: string) => Promise<string>;
      showItemInFolder: (p: string) => Promise<void>;
      onFilesDropped: (handler: (paths: string[]) => void) => void;
    };
  }
}

const MODEL_OPTIONS = [
  { id: "Xenova/whisper-tiny.en",  label: "whisper-tiny.en (~75 MB)" },
  { id: "Xenova/whisper-base.en",  label: "whisper-base.en (~145 MB)" },
  { id: "Xenova/whisper-small.en", label: "whisper-small.en (~244 MB)" },
  { id: "Xenova/whisper-tiny",     label: "whisper-tiny (multilingual)" },
  { id: "Xenova/whisper-base",     label: "whisper-base (multilingual)" },
  { id: "Xenova/whisper-small",    label: "whisper-small (multilingual)" },
];

const LANGUAGES = [
  { id: "auto",  label: "Auto detect" },
  { id: "en",    label: "English" },
  { id: "es",    label: "Spanish" },
  { id: "fr",    label: "French" },
  { id: "de",    label: "German" },
  { id: "ja",    label: "Japanese" },
  { id: "zh",    label: "Chinese" },
  { id: "pt",    label: "Portuguese" },
  { id: "it",    label: "Italian" },
  { id: "ru",    label: "Russian" },
  { id: "ko",    label: "Korean" },
];

const DEFAULT_SETTINGS: Settings = {
  model: "Xenova/whisper-small.en",
  language: "auto",
  defaultExportFormat: "srt",
};

// ============ State ============
let jobs: Job[] = [];
const transcripts = new Map<string, Transcript>();
let currentJobId: string | null = null;
let settings: Settings = DEFAULT_SETTINGS;

let modelLoadProgress: { file: string; loaded: number; total: number } | null = null;
let processing = false; // single-job-at-a-time guard

// Bulk modal state
let pendingBulkFiles: PickedFile[] = [];
let bulkOutputDir: string = "";
let videoScale: number = (() => {
  try { const v = parseFloat(localStorage.getItem("video-scale") ?? "1"); return isFinite(v) && v > 0 ? v : 1; }
  catch { return 1; }
})();
let videoX: number = (() => { try { return parseFloat(localStorage.getItem("video-x") ?? "0") || 0; } catch { return 0; } })();
let videoY: number = (() => { try { return parseFloat(localStorage.getItem("video-y") ?? "0") || 0; } catch { return 0; } })();

function applyVideoTransform() {
  const media = document.getElementById("media") as HTMLElement | null;
  if (!media) return;
  media.style.transformOrigin = "center center";
  media.style.transform = `translate(${videoX}px, ${videoY}px) scale(${videoScale})`;
  media.style.cursor = "grab";
}

function resetVideoTransform() {
  videoScale = 1; videoX = 0; videoY = 0;
  try {
    localStorage.removeItem("video-scale");
    localStorage.removeItem("video-x");
    localStorage.removeItem("video-y");
  } catch {}
  applyVideoTransform();
}

// Back-compat for existing call sites
function applyVideoScale() { applyVideoTransform(); }

// ============ Whisper worker ============
let worker: Worker | null = null;
function getWorker(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL("./whisper-worker.js", import.meta.url), { type: "module" });
  return worker;
}

// ============ Helpers ============
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const $$ = (sel: string) => Array.from(document.querySelectorAll(sel)) as HTMLElement[];

function fmtTime(sec: number | null | undefined): string {
  if (sec == null || !isFinite(sec)) return "—";
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(ss).padStart(2, "0")}`
    : `${m}:${String(ss).padStart(2, "0")}`;
}

function fmtSrtTime(sec: number): string {
  const s = Math.max(0, sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = Math.floor(s % 60);
  const ms = Math.floor((s - Math.floor(s)) * 1000);
  return `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}:${String(ss).padStart(2,"0")},${String(ms).padStart(3,"0")}`;
}

function fmtVttTime(sec: number): string {
  return fmtSrtTime(sec).replace(",", ".");
}

function fmtBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1024**2) return `${(b/1024).toFixed(1)} KB`;
  if (b < 1024**3) return `${(b/1024/1024).toFixed(1)} MB`;
  return `${(b/1024/1024/1024).toFixed(2)} GB`;
}

function fmtRelTime(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return "just now";
  if (diff < 3600_000) return `${Math.floor(diff/60_000)} min ago`;
  if (diff < 86400_000) return `${Math.floor(diff/3600_000)} h ago`;
  return new Date(ts).toLocaleDateString();
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" })[c]!
  );
}

function displayNameFor(j: Job): string {
  return (j.displayName && j.displayName.trim()) || j.fileName;
}

function modelLabel(id: string): string {
  return MODEL_OPTIONS.find(m => m.id === id)?.label ?? id;
}

function startOfDay(ts: number): number {
  const d = new Date(ts); d.setHours(0,0,0,0); return d.getTime();
}

function groupJobs(js: Job[]): { label: string; jobs: Job[] }[] {
  const today = startOfDay(Date.now());
  const yesterday = today - 86400_000;
  const week = today - 7 * 86400_000;
  const buckets: Record<string, Job[]> = { "Now": [], "Today": [], "Yesterday": [], "Previous 7 days": [], "Older": [] };
  for (const j of js) {
    if (j.status === "queued" || j.status === "extracting" || j.status === "transcribing") buckets["Now"].push(j);
    else if (j.createdAt >= today) buckets["Today"].push(j);
    else if (j.createdAt >= yesterday) buckets["Yesterday"].push(j);
    else if (j.createdAt >= week) buckets["Previous 7 days"].push(j);
    else buckets["Older"].push(j);
  }
  return Object.entries(buckets).filter(([_, arr]) => arr.length).map(([label, jobs]) => ({ label, jobs }));
}

// ============ Persistence wrapper ============
async function saveJobs() { await window.api.jobsSave(jobs); }
async function saveSettings() { await window.api.settingsSave(settings); }

// ============ Init ============
async function init() {
  settings = (await window.api.settingsLoad()) ?? DEFAULT_SETTINGS;
  jobs = await window.api.jobsLoad();

  // Rescue any jobs left mid-process from a crash/restart
  for (const j of jobs) {
    if (j.status === "extracting" || j.status === "transcribing") {
      j.status = "error";
      j.error = "Interrupted — please retry";
    }
  }
  await saveJobs();

  populateModelSelectors();
  populateLanguageSelectors();
  renderJobList();
  renderHeader();
  wireUI();

  if (jobs.length > 0) selectJob(jobs[0].id);
  else renderEmptyState();

  // Drain queued jobs (in case the user added several and reopened)
  for (const j of jobs) {
    if (j.status === "queued") processJob(j.id).catch(console.error);
  }
}

function populateModelSelectors() {
  const sel = $<HTMLSelectElement>("model-select");
  sel.innerHTML = "";
  for (const m of MODEL_OPTIONS) {
    const o = document.createElement("option");
    o.value = m.id; o.textContent = m.label;
    if (m.id === settings.model) o.selected = true;
    sel.appendChild(o);
  }
  const sSel = $<HTMLSelectElement>("settings-model");
  sSel.innerHTML = "";
  for (const m of MODEL_OPTIONS) {
    const o = document.createElement("option");
    o.value = m.id; o.textContent = m.label;
    if (m.id === settings.model) o.selected = true;
    sSel.appendChild(o);
  }
}

function populateLanguageSelectors() {
  const sel = $<HTMLSelectElement>("settings-language");
  sel.innerHTML = "";
  for (const l of LANGUAGES) {
    const o = document.createElement("option");
    o.value = l.id; o.textContent = l.label;
    if (l.id === settings.language) o.selected = true;
    sel.appendChild(o);
  }
  const fmtSel = $<HTMLSelectElement>("settings-format");
  if (fmtSel) {
    fmtSel.value = settings.defaultExportFormat;
  }
}

// ============ Job lifecycle ============
function openBulkModal(files: PickedFile[], root: string) {
  pendingBulkFiles = files;
  bulkOutputDir = "";

  const totalSize = files.reduce((sum, f) => sum + f.size, 0);
  $("bulk-summary").innerHTML = `
    <b>${files.length}</b> file${files.length === 1 ? "" : "s"} found in
    <span style="color: var(--text);">${escapeHtml(root)}</span>
    (${fmtBytes(totalSize)} total)
  `;
  $("bulk-out-path").textContent = "No folder selected";
  $("bulk-out-path").title = "";

  // Populate model/lang/format selectors
  const m = $<HTMLSelectElement>("bulk-model");
  m.innerHTML = "";
  for (const opt of MODEL_OPTIONS) {
    const o = document.createElement("option");
    o.value = opt.id; o.textContent = opt.label;
    if (opt.id === settings.model) o.selected = true;
    m.appendChild(o);
  }
  const l = $<HTMLSelectElement>("bulk-language");
  l.innerHTML = "";
  for (const opt of LANGUAGES) {
    const o = document.createElement("option");
    o.value = opt.id; o.textContent = opt.label;
    if (opt.id === settings.language) o.selected = true;
    l.appendChild(o);
  }
  ($<HTMLSelectElement>("bulk-format")).value = settings.defaultExportFormat;
  (document.querySelector('input[name="bulk-out"][value="source"]') as HTMLInputElement).checked = true;

  $("bulk-modal").hidden = false;
}

function startBulkQueue() {
  const format   = $<HTMLSelectElement>("bulk-format").value;
  const model    = $<HTMLSelectElement>("bulk-model").value;
  const language = $<HTMLSelectElement>("bulk-language").value;
  const outRadio = document.querySelector('input[name="bulk-out"]:checked') as HTMLInputElement;
  const outputDir: string = outRadio.value === "source"
    ? "source"
    : (bulkOutputDir || "source");

  if (outRadio.value === "custom" && !bulkOutputDir) {
    flashToast("Pick a folder first");
    return;
  }

  const newJobs: Job[] = pendingBulkFiles.map(f => ({
    id: crypto.randomUUID(),
    filePath: f.filePath,
    fileName: f.fileName,
    fileSize: f.size,
    durationSec: null,
    status: "queued",
    progress: 0,
    error: null,
    createdAt: Date.now(),
    completedAt: null,
    model,
    language: language === "auto" ? null : language,
    autoExport: { format, outputDir },
  }));

  // Most-recently-queued at top
  jobs = [...newJobs, ...jobs];
  saveJobs().then(() => {
    renderJobList();
    if (newJobs.length && !currentJobId) selectJob(newJobs[0].id);
    for (const j of jobs) if (j.status === "queued") processJob(j.id).catch(console.error);
  });

  pendingBulkFiles = [];
  $("bulk-modal").hidden = true;
  const where = outputDir === "source" ? "next to each video" : outputDir;
  flashToast(`Queued ${newJobs.length} · auto-exporting ${format.toUpperCase()} → ${where}`);
}

function autoExportPathFor(job: Job): string {
  const fmt = job.autoExport?.format ?? "srt";
  const baseName = job.fileName.replace(/\.[^.]+$/, "");
  if (!job.autoExport || job.autoExport.outputDir === "source") {
    // Same dir as source, swap extension
    return job.filePath.replace(/\.[^.]+$/, `.${fmt}`);
  }
  // Custom output dir + source basename
  const sep = job.autoExport.outputDir.includes("\\") ? "\\" : "/";
  const dir = job.autoExport.outputDir.replace(/[\\/]+$/, "");
  return `${dir}${sep}${baseName}.${fmt}`;
}

async function ingestFiles(files: PickedFile[]) {
  for (const f of files) {
    const id = crypto.randomUUID();
    const job: Job = {
      id,
      filePath: f.filePath,
      fileName: f.fileName,
      fileSize: f.size,
      durationSec: null,
      status: "queued",
      progress: 0,
      error: null,
      createdAt: Date.now(),
      completedAt: null,
      model: settings.model,
      language: settings.language === "auto" ? null : settings.language,
    };
    jobs.unshift(job);
  }
  await saveJobs();
  renderJobList();
  if (files.length && !currentJobId) selectJob(jobs[0].id);
  // Kick off processing
  for (const j of jobs) {
    if (j.status === "queued") processJob(j.id).catch(console.error);
  }
}

const SAMPLE_RATE = 16000;
const CHUNK_SECONDS = 600; // 10-minute slices keep worker memory bounded

async function processJob(jobId: string) {
  if (processing) return; // one at a time
  const job = jobs.find(j => j.id === jobId);
  if (!job || job.status === "done") return;
  processing = true;
  try {
    job.status = "extracting";
    job.progress = 0;
    await saveJobs();
    renderJobList();
    if (currentJobId === jobId) renderHeader();

    // Read + decode audio (still on main thread — fast for typical files)
    const fileBuf = await window.api.readFile(job.filePath);
    const audio = await decodeAudio(fileBuf);
    job.durationSec = audio.duration;
    // Free the encoded buffer ASAP — we already have decoded samples
    // (Implicit: fileBuf goes out of scope.)

    job.status = "transcribing";
    await saveJobs();
    renderJobList();
    if (currentJobId === jobId) renderHeader();

    const transcript = await transcribeChunked(job, audio);

    transcripts.set(jobId, transcript);
    await window.api.transcriptSave(jobId, transcript);

    job.status = "done";
    job.progress = 1;
    job.completedAt = Date.now();

    // Auto-export if configured (bulk path)
    if (job.autoExport) {
      try {
        const content = buildExport(transcript, job.autoExport.format, job.fileName);
        const outPath = autoExportPathFor(job);
        const written = await window.api.bulkWrite(outPath, content);
        job.exportedPath = written;
        console.log("[auto-export]", written);
      } catch (e) {
        console.error("[auto-export failed]", e);
      }
    }

    await saveJobs();
    renderJobList();
    if (currentJobId === jobId) {
      renderHeader();
      renderTranscript(transcript);
      renderRail();
    }
  } catch (err: any) {
    console.error("[transcribe failed]", err);
    job.status = "error";
    job.error = err?.message ?? String(err);
    await saveJobs();
    renderJobList();
    if (currentJobId === jobId) {
      renderHeader();
      renderTranscriptError(job.error!);
    }
  } finally {
    processing = false;
    // Next queued?
    const next = jobs.find(j => j.status === "queued");
    if (next) processJob(next.id).catch(console.error);
  }
}

// Chunked transcription: split the decoded audio into ≤CHUNK_SECONDS slices and
// process each in the worker. Keeps Whisper memory bounded for long videos and
// streams progress + live preview across the whole file.
async function transcribeChunked(job: Job, audio: DecodedAudio): Promise<Transcript> {
  const totalSamples = audio.samples.length;
  const samplesPerChunk = SAMPLE_RATE * CHUNK_SECONDS;
  const totalDuration = audio.duration;

  // Single-pass fast path for short files
  if (totalSamples <= samplesPerChunk) {
    return runWhisperInWorker(job, audio, 0, totalDuration);
  }

  const accumulated: Segment[] = [];
  let fullText = "";
  for (let offset = 0; offset < totalSamples; offset += samplesPerChunk) {
    const end = Math.min(offset + samplesPerChunk, totalSamples);
    // Copy so the slice owns its buffer and can be transferred
    const slice = new Float32Array(audio.samples.subarray(offset, end));
    const offsetSec = offset / SAMPLE_RATE;
    const sliceAudio: DecodedAudio = { samples: slice, duration: slice.length / SAMPLE_RATE };

    const partial = await runWhisperInWorker(
      job, sliceAudio, offsetSec, totalDuration,
      (live) => {
        if (currentJobId !== job.id) return;
        const merged = [
          ...accumulated,
          ...live.map((s) => ({ ...s, start: s.start + offsetSec, end: s.end + offsetSec })),
        ];
        renderTranscriptStream(merged);
        renderHeader();
      }
    );

    for (const s of partial.segments) {
      accumulated.push({
        start: s.start + offsetSec,
        end: s.end + offsetSec,
        text: s.text,
        speaker: s.speaker,
      });
    }
    if (partial.fullText) fullText += (fullText ? " " : "") + partial.fullText;
  }

  return {
    jobId: job.id,
    segments: accumulated,
    fullText: fullText.trim(),
    language: job.language,
  };
}

function runWhisperInWorker(
  job: Job,
  audio: DecodedAudio,
  offsetSec: number,
  totalDuration: number,
  onLive?: (segs: Segment[]) => void,
): Promise<Transcript> {
  const w = getWorker();
  return new Promise((resolve, reject) => {
    const onMsg = (e: MessageEvent) => {
      const m = e.data;
      if (m.jobId && m.jobId !== job.id) return;
      switch (m.type) {
        case "model_loading":
          modelLoadProgress = { file: "preparing…", loaded: 0, total: 1 };
          renderHeader(); renderJobList();
          break;
        case "model_progress": {
          const info = m.info;
          if (info?.status === "progress" && typeof info.progress === "number") {
            modelLoadProgress = { file: info.file, loaded: info.loaded ?? 0, total: info.total ?? 1 };
            renderHeader(); renderJobList();
          } else if (info?.status === "done") {
            modelLoadProgress = { file: info.file, loaded: 1, total: 1 };
            renderHeader();
          }
          break;
        }
        case "model_loaded":
          modelLoadProgress = null;
          renderHeader();
          break;
        case "chunks": {
          const chunks: { start: number; end: number; text: string }[] = m.chunks ?? [];
          if (!chunks.length) return;
          const last = chunks[chunks.length - 1];
          const t1 = last?.end;
          if (t1 != null && totalDuration > 0) {
            job.progress = Math.max(job.progress, Math.min(0.99, (offsetSec + t1) / totalDuration));
          }
          if (onLive) {
            onLive(chunks.map((c) => ({
              start: c.start,
              end: c.end,
              text: c.text.trim(),
              speaker: "Speaker 1",
            })));
          } else if (currentJobId === job.id) {
            renderTranscriptStream(chunks.map((c) => ({
              start: offsetSec + c.start,
              end: offsetSec + c.end,
              text: c.text.trim(),
              speaker: "Speaker 1",
            })));
            renderHeader();
          }
          renderJobList();
          break;
        }
        case "done": {
          w.removeEventListener("message", onMsg);
          const result = m.result;
          const chunks = (result?.chunks ?? []) as { start: number; end: number; text: string }[];
          const segments: Segment[] = chunks.map((c) => ({
            start: c.start,
            end: c.end,
            text: c.text.trim(),
            speaker: "Speaker 1",
          }));
          resolve({
            jobId: job.id,
            segments,
            fullText: (result?.text ?? "").trim(),
            language: job.language,
          });
          break;
        }
        case "error":
          w.removeEventListener("message", onMsg);
          reject(new Error(m.message));
          break;
      }
    };
    w.addEventListener("message", onMsg);
    w.postMessage(
      {
        type: "transcribe",
        jobId: job.id,
        audio: audio.samples,
        duration: audio.duration,
        modelName: job.model,
        language: job.language,
      },
      [audio.samples.buffer],
    );
  });
}

// ============ Audio decoding ============
interface DecodedAudio {
  samples: Float32Array;
  duration: number;
}

async function decodeAudio(buf: ArrayBuffer): Promise<DecodedAudio> {
  // Whisper expects 16kHz mono Float32
  const ctx = new AudioContext({ sampleRate: 16000 });
  const decoded = await ctx.decodeAudioData(buf.slice(0));
  const mono = mixDownToMono(decoded);
  await ctx.close();
  return { samples: mono, duration: decoded.duration };
}

function mixDownToMono(buf: AudioBuffer): Float32Array {
  if (buf.numberOfChannels === 1) return buf.getChannelData(0);
  const out = new Float32Array(buf.length);
  for (let ch = 0; ch < buf.numberOfChannels; ch++) {
    const data = buf.getChannelData(ch);
    for (let i = 0; i < buf.length; i++) out[i] += data[i] / buf.numberOfChannels;
  }
  return out;
}

// ============ Selection / loading ============
async function selectJob(id: string) {
  currentJobId = id;
  $$(".chat-item").forEach(el => el.classList.toggle("active", el.dataset.id === id));
  renderHeader();
  await loadPlayer(id);
  let t = transcripts.get(id);
  if (!t) {
    t = (await window.api.transcriptLoad(id)) ?? undefined;
    if (t) transcripts.set(id, t);
  }
  const job = jobs.find(j => j.id === id);
  if (t) renderTranscript(t);
  else if (job?.status === "error") renderTranscriptError(job.error ?? "Unknown error");
  else if (job?.status === "queued" || job?.status === "extracting" || job?.status === "transcribing")
    renderTranscriptPending(job);
  else renderTranscriptEmpty();
  renderRail();
}

async function loadPlayer(id: string) {
  const job = jobs.find(j => j.id === id);
  const wrap = $("player");
  if (!job) { wrap.innerHTML = ""; return; }
  const ext = displayNameFor(job).split(".").pop()?.toLowerCase() || "";
  const url = await window.api.fileUrl(job.filePath);
  const isVideo = ["mp4","webm","mov","mkv","avi","m4v"].includes(ext);
  if (isVideo) {
    wrap.innerHTML = `<video id="media" src="${url}" preload="metadata" style="object-fit:contain;background:#000;"></video>`;
  } else {
    wrap.innerHTML = `
      <div class="audio-player">
        <div class="audio-icon">♪</div>
        <div class="audio-name">${escapeHtml(displayNameFor(job))}</div>
        <audio id="media" src="${url}" preload="metadata" style="display:none;"></audio>
      </div>`;
  }
  console.log("[loadPlayer] media URL:", url, "isVideo:", isVideo);
  applyVideoScale(); // restore user's previous scale

  const media = document.getElementById("media") as HTMLMediaElement | null;
  if (!media) return;

  media.addEventListener("loadedmetadata", () => {
    if (isFinite(media.duration)) {
      job.durationSec = media.duration;
      $("time-total").textContent = fmtTime(media.duration);
    }
    if (isVideo) {
      const vid = media as HTMLVideoElement;
      const w = vid.videoWidth, h = vid.videoHeight;
      if (w && h) {
        job.videoWidth = w;
        job.videoHeight = h;
        applyVideoAspect(w, h);
        saveJobs();
        renderRail();
      }
    } else {
      job.isAudioOnly = true;
      applyAudioLayout();
    }
  });

  media.addEventListener("error", () => {
    const err = media.error;
    showPlayerError(job, err);
  });

  media.addEventListener("timeupdate", () => {
    const cur = media.currentTime;
    $("time-current").textContent = fmtTime(cur);
    if (media.duration && isFinite(media.duration)) {
      const pct = (cur / media.duration) * 100;
      ($("seekbar-fill") as HTMLElement).style.width = pct + "%";
      ($("seekbar-thumb") as HTMLElement).style.left = pct + "%";
    }
    highlightActiveLine(cur);
  });

  media.addEventListener("play",  () => { $("play-btn").textContent = "⏸"; });
  media.addEventListener("pause", () => { $("play-btn").textContent = "▶"; });
  media.addEventListener("ended", () => { $("play-btn").textContent = "▶"; });
  media.addEventListener("volumechange", () => { $("mute-btn").textContent = media.muted ? "🔇" : "🔊"; });

  // If we already know the aspect from metadata persisted earlier, apply immediately
  if (job.isAudioOnly) applyAudioLayout();
  else if (job.videoWidth && job.videoHeight) applyVideoAspect(job.videoWidth, job.videoHeight);
  else resetPlayerLayout();
}

function userHasManualSize(): boolean {
  try { return !!localStorage.getItem("player-h"); } catch { return false; }
}

// Player is intentionally small — auto-resize disabled because the embedded
// player doesn't reliably honor source aspect ratios across formats.
// User can drag the resize handle (or use the native video fullscreen) for more.
function applyVideoAspect(_w: number, _h: number) {
  if (userHasManualSize()) return;
  const ws = document.querySelector(".workspace") as HTMLElement | null;
  if (!ws) return;
  ws.style.setProperty("--player-h", "240px");
}

function applyAudioLayout() {
  if (userHasManualSize()) return;
  const ws = document.querySelector(".workspace") as HTMLElement | null;
  if (!ws) return;
  ws.style.setProperty("--player-h", "160px");
}

function resetPlayerLayout() {
  if (userHasManualSize()) return;
  const ws = document.querySelector(".workspace") as HTMLElement | null;
  if (!ws) return;
  ws.style.setProperty("--player-h", "240px");
}

function showPlayerError(job: Job, err: MediaError | null) {
  const wrap = $("player");
  const codeMap: Record<number, string> = {
    1: "Aborted",
    2: "Network error",
    3: "Decode error — codec not supported by Chromium",
    4: "Source not supported (container or codec)",
  };
  const reason = err ? (codeMap[err.code] ?? `Error code ${err.code}`) : "Unknown error";
  wrap.innerHTML = `
    <div class="audio-player">
      <div class="audio-icon" style="color:var(--status-error);">⚠</div>
      <div class="audio-name">Can't play "${escapeHtml(displayNameFor(job))}" in the embedded player</div>
      <div class="muted">${escapeHtml(reason)}</div>
      <div class="muted">Transcription still works — only in-app playback is affected.</div>
      <button class="btn-ghost" id="reveal-source">Open in external player</button>
    </div>`;
  $("reveal-source")?.addEventListener("click", () => window.api.showItemInFolder(job.filePath));
}

function togglePlay() {
  const media = document.getElementById("media") as HTMLMediaElement | null;
  console.log("[togglePlay] media=", media, "paused=", media?.paused, "readyState=", media?.readyState, "src=", media?.src?.slice(0, 80));
  if (!media) { console.warn("[togglePlay] no #media element"); return; }
  if (media.paused) {
    media.play()
      .then(() => console.log("[togglePlay] playing OK"))
      .catch((err) => console.error("[togglePlay] play() failed:", err));
  } else {
    media.pause();
  }
}

function seekTo(sec: number) {
  const media = document.getElementById("media") as HTMLMediaElement | null;
  if (!media) return;
  media.currentTime = sec;
  if (media.paused) media.play().catch(() => {});
}

function highlightActiveLine(sec: number) {
  const lines = $$("#transcript .t-line");
  let active: HTMLElement | null = null;
  for (const el of lines) {
    const start = parseFloat(el.dataset.start ?? "0");
    const end = parseFloat(el.dataset.end ?? "0");
    if (sec >= start && sec < end) { active = el; break; }
  }
  lines.forEach(el => el.classList.toggle("t-line-active", el === active));
}

// ============ Rendering ============
function renderHeader() {
  const job = jobs.find(j => j.id === currentJobId);
  $("chat-title").textContent = job?.fileName ?? "—";
  const chip = $("status-chip");
  if (!job) {
    chip.hidden = true;
  } else {
    chip.hidden = false;
    chip.className = "status-chip";
    if (job.status === "done") {
      chip.classList.add("status-chip-done");
      chip.textContent = "Done";
    } else if (job.status === "error") {
      chip.classList.add("status-chip-error");
      chip.textContent = "Error";
    } else if (job.status === "queued") {
      chip.textContent = "Queued";
    } else if (job.status === "extracting") {
      chip.classList.add("status-chip-processing");
      chip.textContent = "Decoding…";
    } else if (job.status === "transcribing") {
      chip.classList.add("status-chip-processing");
      const pct = Math.round((job.progress || 0) * 100);
      chip.textContent = modelLoadProgress
        ? `Loading model… ${Math.round((modelLoadProgress.loaded / Math.max(modelLoadProgress.total, 1)) * 100)}%`
        : `Transcribing ${pct}%`;
    }
  }

  // Update model selector value
  const sel = $<HTMLSelectElement>("model-select");
  if (sel && job) sel.value = job.model;
  else if (sel) sel.value = settings.model;
}

function renderJobList() {
  const list = $("video-list");
  const groups = groupJobs(jobs);
  if (groups.length === 0) {
    list.innerHTML = `<div class="empty-list">No videos yet.<br/>Click + Add video or drop files anywhere.</div>`;
    return;
  }
  list.innerHTML = groups.map(g => `
    <div class="chat-section">
      <div class="section-label">${escapeHtml(g.label)}</div>
      ${g.jobs.map(j => renderJobItem(j)).join("")}
    </div>
  `).join("");

  $$(".chat-item").forEach(el => {
    el.addEventListener("click", (e) => {
      const target = e.target as HTMLElement;
      if (target.classList.contains("job-delete")) return;
      if (target.classList.contains("job-rename")) return;
      if (target.tagName === "INPUT") return; // in-place rename input
      selectJob(el.dataset.id!);
    });
  });
  $$(".job-delete").forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const id = btn.getAttribute("data-del");
      if (id) deleteJob(id);
    });
  });
  $$(".job-rename").forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const id = btn.getAttribute("data-ren");
      if (id) startRename(id);
    });
  });
  $$(".chat-item-title").forEach(t => {
    t.addEventListener("dblclick", (e) => {
      e.stopPropagation();
      const id = (t as HTMLElement).dataset.rename;
      if (id) startRename(id);
    });
  });
}

function startRename(jobId: string) {
  const job = jobs.find(j => j.id === jobId);
  if (!job) return;
  const titleEl = document.querySelector(`.chat-item-title[data-rename="${jobId}"]`) as HTMLElement | null;
  if (!titleEl) return;
  const current = displayNameFor(job);
  const input = document.createElement("input");
  input.type = "text";
  input.className = "chat-item-title-input";
  input.value = current;
  titleEl.replaceWith(input);
  input.focus();
  input.select();

  let done = false;
  const finish = async (save: boolean) => {
    if (done) return;
    done = true;
    const v = input.value.trim();
    if (save && v && v !== job.fileName) job.displayName = v;
    if (save && v === job.fileName) job.displayName = null;
    if (save) await saveJobs();
    renderJobList();
    if (currentJobId === jobId) renderHeader();
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") finish(true);
    else if (e.key === "Escape") finish(false);
  });
  input.addEventListener("blur", () => finish(true));
}

function renderJobItem(j: Job): string {
  const active = j.id === currentJobId ? " active" : "";
  const meta = (() => {
    if (j.status === "queued") return "Queued";
    if (j.status === "extracting") return "Decoding audio…";
    if (j.status === "transcribing") return modelLoadProgress
      ? `Loading model…`
      : `Transcribing · ${Math.round(j.progress * 100)}%`;
    if (j.status === "done") return j.exportedPath
      ? `Done · exported ${j.autoExport?.format?.toUpperCase() ?? ""}`
      : `Done · ${fmtRelTime(j.completedAt ?? j.createdAt)}`;
    if (j.status === "error") return `Failed · click to retry`;
    return "";
  })();
  const dot = `status-${j.status === "extracting" || j.status === "transcribing" ? "processing" : j.status}`;
  const progressBar = j.status === "transcribing"
    ? `<div class="progress-bar"><div class="progress-fill" style="width:${Math.round(j.progress*100)}%"></div></div>`
    : "";
  return `
    <a class="chat-item${active}" data-id="${j.id}">
      <div class="job-row">
        <div class="status-dot ${dot}"></div>
        <div class="job-info">
          <div class="chat-item-title" data-rename="${j.id}" title="Double-click to rename">${escapeHtml(displayNameFor(j))}</div>
          <div class="job-meta">${escapeHtml(meta)}</div>
        </div>
        <div class="job-duration">${fmtTime(j.durationSec)}</div>
        <button class="job-rename" data-ren="${j.id}" title="Rename">✎</button>
        <button class="job-delete" data-del="${j.id}" title="Delete">✕</button>
      </div>
      ${progressBar}
    </a>`;
}

async function deleteJob(jobId: string) {
  const job = jobs.find(j => j.id === jobId);
  if (!job) return;
  jobs = jobs.filter(j => j.id !== jobId);
  transcripts.delete(jobId);
  try { await window.api.transcriptDelete(jobId); } catch {}
  await saveJobs();
  if (currentJobId === jobId) {
    currentJobId = null;
    if (jobs.length) selectJob(jobs[0].id);
    else { renderEmptyState(); ($("player") as HTMLElement).innerHTML = ""; renderRail(); }
  }
  renderJobList();
  flashToast(`Deleted "${displayNameFor(job)}"`);
}

function renderTranscript(t: Transcript) {
  const el = $("transcript");
  if (!t.segments.length) {
    el.innerHTML = `<div class="empty-transcript">No speech detected.</div>`;
    return;
  }
  el.innerHTML = t.segments.map((s, i) => renderSegment(s, i)).join("");
  wireTranscriptLines();
}

function renderTranscriptStream(segs: Segment[]) {
  const el = $("transcript");
  el.innerHTML = segs.map((s, i) => renderSegment(s, i)).join("") +
    `<div class="t-line t-pending">
      <div class="t-time">…</div>
      <div class="t-speaker speaker-1">…</div>
      <div class="t-text"><span class="dots">streaming</span></div>
    </div>`;
  wireTranscriptLines();
  // auto-scroll to bottom
  el.scrollTop = el.scrollHeight;
}

function renderSegment(s: Segment, i: number): string {
  const speakerNum = ((parseInt((s.speaker ?? "Speaker 1").replace(/\D/g, "") || "1") - 1) % 5) + 1;
  return `
    <div class="t-line" data-start="${s.start}" data-end="${s.end}" data-idx="${i}">
      <div class="t-time">${fmtTime(s.start)}</div>
      <div class="t-speaker speaker-${speakerNum}">${escapeHtml(s.speaker ?? "Speaker 1")}</div>
      <div class="t-text">${escapeHtml(s.text)}</div>
    </div>`;
}

function wireTranscriptLines() {
  $$("#transcript .t-line").forEach(el => {
    if (el.classList.contains("t-pending")) return;
    el.addEventListener("click", () => {
      const start = parseFloat(el.dataset.start ?? "0");
      seekTo(start);
    });
  });
}

function renderSummary(t: Transcript) {
  const el = $("transcript");
  const words = t.fullText.split(/\s+/).filter(Boolean).length;
  const duration = t.segments.length ? t.segments[t.segments.length - 1].end : 0;
  const wpm = duration > 0 ? Math.round((words / duration) * 60) : 0;

  // Paragraph-break the transcript: group consecutive segments and break on long gaps.
  const paragraphs: string[] = [];
  let current = "";
  let prevEnd = 0;
  for (const s of t.segments) {
    const gap = s.start - prevEnd;
    if (gap > 3 && current) { paragraphs.push(current.trim()); current = ""; }
    current += " " + s.text;
    prevEnd = s.end;
  }
  if (current.trim()) paragraphs.push(current.trim());

  el.innerHTML = `
    <div class="summary-pane">
      <div class="summary-stats">
        <div class="stat"><div class="stat-num">${words.toLocaleString()}</div><div class="stat-label">words</div></div>
        <div class="stat"><div class="stat-num">${fmtTime(duration)}</div><div class="stat-label">duration</div></div>
        <div class="stat"><div class="stat-num">${wpm}</div><div class="stat-label">words/min</div></div>
        <div class="stat"><div class="stat-num">${t.segments.length}</div><div class="stat-label">segments</div></div>
        <div class="stat"><div class="stat-num">${paragraphs.length}</div><div class="stat-label">paragraphs</div></div>
      </div>
      <div class="summary-body">
        ${paragraphs.map(p => `<p>${escapeHtml(p)}</p>`).join("")}
      </div>
    </div>`;
}

function renderChapters(t: Transcript) {
  const el = $("transcript");
  // Split into 5-minute chapters
  const CHAPTER_LEN = 300;
  const chapters: { start: number; end: number; text: string }[] = [];
  let bucket = { start: 0, end: 0, text: "" };
  for (const s of t.segments) {
    if (s.start - bucket.start > CHAPTER_LEN && bucket.text) {
      chapters.push({ ...bucket });
      bucket = { start: s.start, end: s.end, text: "" };
    }
    bucket.text += " " + s.text;
    bucket.end = s.end;
  }
  if (bucket.text) chapters.push(bucket);

  if (!chapters.length) {
    el.innerHTML = `<div class="empty-transcript"><div class="empty-icon">📑</div><div class="empty-title">No chapters yet</div></div>`;
    return;
  }
  el.innerHTML = `<div class="chapters-pane">${
    chapters.map((c, i) => {
      const title = c.text.trim().split(/[.!?]/)[0].trim().slice(0, 80);
      return `
        <div class="chapter" data-start="${c.start}">
          <div class="chapter-num">${i + 1}</div>
          <div class="chapter-body">
            <div class="chapter-time">${fmtTime(c.start)} → ${fmtTime(c.end)}</div>
            <div class="chapter-title">${escapeHtml(title || "(untitled)")}</div>
            <div class="chapter-preview">${escapeHtml(c.text.trim().slice(0, 200))}…</div>
          </div>
        </div>`;
    }).join("")
  }</div>`;
  el.querySelectorAll(".chapter").forEach(ch => {
    ch.addEventListener("click", () => {
      const start = parseFloat((ch as HTMLElement).dataset.start ?? "0");
      seekTo(start);
    });
  });
}

function renderSpeakers(t: Transcript) {
  const el = $("transcript");
  const bySpeaker = new Map<string, Segment[]>();
  for (const s of t.segments) {
    const sp = s.speaker ?? "Speaker 1";
    if (!bySpeaker.has(sp)) bySpeaker.set(sp, []);
    bySpeaker.get(sp)!.push(s);
  }
  if (!bySpeaker.size) {
    el.innerHTML = `<div class="empty-transcript"><div class="empty-icon">👤</div><div class="empty-title">No speakers detected</div></div>`;
    return;
  }
  el.innerHTML = `<div class="speakers-pane">${
    Array.from(bySpeaker.entries()).map(([name, segs], i) => {
      const totalSec = segs.reduce((sum, s) => sum + (s.end - s.start), 0);
      const words = segs.reduce((sum, s) => sum + s.text.split(/\s+/).filter(Boolean).length, 0);
      const num = (i % 5) + 1;
      return `
        <div class="speaker-card">
          <div class="speaker-header">
            <div class="speaker-dot speaker-${num}"></div>
            <div class="speaker-name-big">${escapeHtml(name)}</div>
            <div class="speaker-stats">${segs.length} segments · ${fmtTime(totalSec)} · ${words} words</div>
          </div>
          <div class="speaker-utterances">
            ${segs.slice(0, 50).map(s => `
              <div class="speaker-utterance" data-start="${s.start}">
                <span class="t-time">${fmtTime(s.start)}</span>
                <span class="speaker-text">${escapeHtml(s.text)}</span>
              </div>`).join("")}
            ${segs.length > 50 ? `<div class="muted" style="padding:8px;">…${segs.length - 50} more segments</div>` : ""}
          </div>
        </div>`;
    }).join("")
  }</div>`;
  el.querySelectorAll(".speaker-utterance").forEach(u => {
    u.addEventListener("click", () => {
      const start = parseFloat((u as HTMLElement).dataset.start ?? "0");
      seekTo(start);
    });
  });
}

function renderTranscriptEmpty() {
  $("transcript").innerHTML = `
    <div class="empty-transcript">
      <div class="empty-icon">🎙</div>
      <div class="empty-title">Drop a video or audio file</div>
      <div class="empty-sub">or click <b>+ Add video</b> in the sidebar</div>
    </div>`;
}

function renderTranscriptPending(job: Job) {
  const stage = job.status === "queued" ? "Waiting in queue…"
              : job.status === "extracting" ? "Decoding audio…"
              : modelLoadProgress ? `Loading model — ${Math.round((modelLoadProgress.loaded / Math.max(modelLoadProgress.total,1)) * 100)}%`
              : `Transcribing — ${Math.round(job.progress * 100)}%`;
  $("transcript").innerHTML = `
    <div class="empty-transcript">
      <div class="empty-icon">⏳</div>
      <div class="empty-title">${escapeHtml(stage)}</div>
      <div class="empty-sub">${escapeHtml(displayNameFor(job))}</div>
    </div>`;
}

function renderTranscriptError(msg: string) {
  $("transcript").innerHTML = `
    <div class="empty-transcript">
      <div class="empty-icon" style="color: var(--status-error);">⚠</div>
      <div class="empty-title">Transcription failed</div>
      <div class="empty-sub">${escapeHtml(msg)}</div>
      <button class="btn-ghost" id="retry-btn" style="margin-top:14px;">Retry</button>
    </div>`;
  $("retry-btn")?.addEventListener("click", () => {
    const job = jobs.find(j => j.id === currentJobId);
    if (!job) return;
    job.status = "queued";
    job.error = null;
    job.progress = 0;
    saveJobs().then(() => { renderJobList(); processJob(job.id); });
  });
}

function renderEmptyState() {
  renderTranscriptEmpty();
  $("chat-title").textContent = "—";
  $("status-chip").hidden = true;
}

function renderRail() {
  const job = jobs.find(j => j.id === currentJobId);
  if (!job) { $("rail").hidden = true; document.querySelector(".app")?.classList.remove("has-rail"); return; }
  const t = transcripts.get(job.id);
  const speakerCount = t ? new Set(t.segments.map(s => s.speaker ?? "Speaker 1")).size : 0;

  const resolution = job.videoWidth && job.videoHeight
    ? `${job.videoWidth} × ${job.videoHeight}`
    : (job.isAudioOnly ? "Audio only" : "—");
  const aspect = job.videoWidth && job.videoHeight
    ? (() => {
        const a = job.videoWidth / job.videoHeight;
        if (Math.abs(a - 16/9) < 0.02) return "16:9";
        if (Math.abs(a - 4/3) < 0.02) return "4:3";
        if (Math.abs(a - 9/16) < 0.02) return "9:16 (portrait)";
        if (Math.abs(a - 1) < 0.02) return "1:1 (square)";
        if (Math.abs(a - 21/9) < 0.02) return "21:9";
        return a.toFixed(2) + ":1";
      })()
    : "—";
  const ext = displayNameFor(job).split(".").pop()?.toLowerCase() ?? "";
  $("rail-file").innerHTML = `
    <div class="kv"><span>Name</span><span title="${escapeHtml(displayNameFor(job))}">${escapeHtml(displayNameFor(job))}</span></div>
    <div class="kv"><span>Format</span><span>.${escapeHtml(ext)}</span></div>
    <div class="kv"><span>Size</span><span>${fmtBytes(job.fileSize)}</span></div>
    <div class="kv"><span>Duration</span><span>${fmtTime(job.durationSec)}</span></div>
    <div class="kv"><span>Resolution</span><span>${escapeHtml(resolution)}</span></div>
    <div class="kv"><span>Aspect</span><span>${escapeHtml(aspect)}</span></div>
    <div class="kv"><span>Path</span><span class="path-cell" title="${escapeHtml(job.filePath)}">${escapeHtml(job.filePath)}</span></div>
  `;

  $("rail-job").innerHTML = `
    <div class="kv"><span>Model</span><span>${escapeHtml(modelLabel(job.model))}</span></div>
    <div class="kv"><span>Language</span><span>${escapeHtml(job.language ?? "Auto")}</span></div>
    <div class="kv"><span>Status</span><span>${escapeHtml(job.status)}</span></div>
    <div class="kv"><span>Created</span><span>${escapeHtml(fmtRelTime(job.createdAt))}</span></div>
    ${job.completedAt ? `<div class="kv"><span>Completed</span><span>${escapeHtml(fmtRelTime(job.completedAt))}</span></div>` : ""}
  `;

  $("rail-speakers").innerHTML = speakerCount
    ? Array.from({ length: speakerCount }, (_, i) => `
      <div class="speaker-row">
        <div class="speaker-swatch speaker-${(i % 5) + 1}"></div>
        <input class="speaker-name" value="Speaker ${i + 1}" />
      </div>`).join("")
    : `<div class="muted">No speakers (transcription pending).</div>`;
}

// ============ Export ============
function buildExport(t: Transcript, fmt: string, filename: string): string {
  switch (fmt) {
    case "srt": return t.segments.map((s, i) =>
      `${i + 1}\n${fmtSrtTime(s.start)} --> ${fmtSrtTime(s.end)}\n${s.text}\n`
    ).join("\n");
    case "vtt": return "WEBVTT\n\n" + t.segments.map((s) =>
      `${fmtVttTime(s.start)} --> ${fmtVttTime(s.end)}\n${s.text}\n`
    ).join("\n");
    case "txt": return t.segments.map(s => s.text).join("\n");
    case "json": return JSON.stringify(t, null, 2);
    case "md": {
      const lines = t.segments.map(s => `- **[${fmtTime(s.start)}]** ${s.speaker ?? "Speaker 1"}: ${s.text}`);
      return `# Transcript — ${filename}\n\n${lines.join("\n")}\n`;
    }
    default: return t.fullText;
  }
}

async function doExport(fmt: string) {
  const id = currentJobId;
  if (!id) return;
  const t = transcripts.get(id);
  const job = jobs.find(j => j.id === id);
  if (!t || !job) return;
  const base = displayNameFor(job).replace(/\.[^.]+$/, "");
  const content = buildExport(t, fmt, displayNameFor(job));
  const saved = await window.api.exportSave(`${base}.${fmt}`, content);
  if (saved) {
    console.log("[exported]", saved);
    flashToast(`Exported to ${saved}`);
  }
}

async function doCopy() {
  const id = currentJobId;
  if (!id) return;
  const t = transcripts.get(id);
  if (!t) return;
  await navigator.clipboard.writeText(t.fullText || t.segments.map(s => s.text).join("\n"));
  flashToast("Transcript copied");
}

// ============ Toast ============
function flashToast(msg: string) {
  let el = document.getElementById("toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "toast"; el.className = "toast";
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.add("show");
  setTimeout(() => el?.classList.remove("show"), 2200);
}

// ============ UI wiring ============
function wireUI() {
  // Add video button (single or multi-file select)
  $("add-video").addEventListener("click", async () => {
    const files = await window.api.pickFiles();
    if (!files.length) return;
    const existing = new Set(jobs.map(j => j.filePath));
    const fresh = files.filter(f => !existing.has(f.filePath));
    const skipped = files.length - fresh.length;
    if (fresh.length) ingestFiles(fresh);
    if (skipped) flashToast(`${skipped} already in queue — skipped`);
  });

  // Add folder button (recursive scan → bulk modal)
  $("add-folder").addEventListener("click", async () => {
    flashToast("Scanning folder…");
    const { root, files } = await window.api.pickFolder();
    if (!root) return;
    if (!files.length) { flashToast(`No supported media files in ${root.split(/[\\/]/).pop()}`); return; }
    const existing = new Set(jobs.map(j => j.filePath));
    const fresh = files.filter(f => !existing.has(f.filePath));
    if (!fresh.length) { flashToast(`All ${files.length} files already in queue`); return; }
    openBulkModal(fresh, root);
  });

  // Bulk modal
  $("close-bulk").addEventListener("click", () => { $("bulk-modal").hidden = true; });
  $("cancel-bulk").addEventListener("click", () => { $("bulk-modal").hidden = true; });
  $("bulk-modal").addEventListener("click", (e) => {
    if ((e.target as HTMLElement).id === "bulk-modal") $("bulk-modal").hidden = true;
  });
  $("bulk-out-pick").addEventListener("click", async () => {
    const dir = await window.api.pickDir();
    if (dir) {
      bulkOutputDir = dir;
      $("bulk-out-path").textContent = dir;
      $("bulk-out-path").title = dir;
      (document.querySelector('input[name="bulk-out"][value="custom"]') as HTMLInputElement).checked = true;
    }
  });
  $("start-bulk").addEventListener("click", () => startBulkQueue());

  // Search filter
  $<HTMLInputElement>("search").addEventListener("input", (e) => {
    const q = (e.target as HTMLInputElement).value.toLowerCase();
    $$(".chat-item").forEach(el => {
      const title = (el.querySelector(".chat-item-title")?.textContent ?? "").toLowerCase();
      el.style.display = title.includes(q) ? "" : "none";
    });
  });

  // Drag-drop overlay — timer-based show/hide (depth counters are unreliable).
  const dropOverlay = $("drop-overlay");
  let overlayTimer: number | undefined;
  const showOverlay = () => {
    dropOverlay.hidden = false;
    clearTimeout(overlayTimer);
    overlayTimer = window.setTimeout(() => { dropOverlay.hidden = true; }, 150);
  };
  const hideOverlay = () => {
    clearTimeout(overlayTimer);
    dropOverlay.hidden = true;
  };
  window.addEventListener("dragover", (e) => {
    if (!e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault();
    showOverlay();
  });
  window.addEventListener("drop", (e) => {
    e.preventDefault();
    hideOverlay();
    // Actual path resolution happens in preload (webUtils needs the original File)
  });
  window.addEventListener("dragend", hideOverlay);
  // Click anywhere on overlay also dismisses
  dropOverlay.addEventListener("click", hideOverlay);

  // Receive resolved file paths from preload-side drop listener
  console.log("[renderer] subscribing to onFilesDropped, api keys:", Object.keys(window.api ?? {}));
  window.api.onFilesDropped(async (paths) => {
    console.log("[renderer] onFilesDropped:", paths);
    hideOverlay();
    const items = paths.map(p => ({
      name: p.split(/[\\/]/).pop() || p,
      path: p,
    }));
    const resolved = await window.api.resolveDropped(items);
    console.log("[renderer] resolved:", resolved);
    if (resolved.length) ingestFiles(resolved);
    else flashToast("Couldn't read dropped file(s)");
  });

  // Sidebar collapse
  $("toggle-sidebar").addEventListener("click", () => {
    document.querySelector(".app")!.classList.add("sidebar-collapsed");
    $("open-sidebar").hidden = false;
  });
  $("open-sidebar").addEventListener("click", () => {
    document.querySelector(".app")!.classList.remove("sidebar-collapsed");
    $("open-sidebar").hidden = true;
  });

  // Rail
  $("toggle-rail").addEventListener("click", () => {
    document.querySelector(".app")!.classList.add("has-rail");
    $("rail").hidden = false;
    renderRail();
  });
  $("close-rail").addEventListener("click", () => {
    document.querySelector(".app")!.classList.remove("has-rail");
    $("rail").hidden = true;
  });

  // Tabs
  $$(".tab").forEach(tab => {
    tab.addEventListener("click", () => {
      console.log("[tab click]", tab.dataset.tab);
      $$(".tab").forEach(t => t.classList.remove("active"));
      tab.classList.add("active");
      const which = tab.dataset.tab;
      const t = currentJobId ? transcripts.get(currentJobId) : null;
      if (!t) { renderTranscriptEmpty(); return; }
      if (which === "transcript") renderTranscript(t);
      else if (which === "summary") renderSummary(t);
      else if (which === "chapters") renderChapters(t);
      else if (which === "speakers") renderSpeakers(t);
    });
  });

  // Custom player controls (separated from the zoom/pan-transformed video)
  $("play-btn").addEventListener("click", () => {
    console.log("[play-btn click]");
    togglePlay();
  });
  $("seekbar").addEventListener("click", (e) => {
    const media = document.getElementById("media") as HTMLMediaElement | null;
    if (!media || !media.duration || !isFinite(media.duration)) return;
    const rect = ($("seekbar") as HTMLElement).getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    media.currentTime = pct * media.duration;
  });
  $("mute-btn").addEventListener("click", () => {
    const media = document.getElementById("media") as HTMLMediaElement | null;
    if (!media) return;
    media.muted = !media.muted;
  });
  const speeds = [1, 1.25, 1.5, 1.75, 2, 0.5, 0.75];
  let speedIdx = 0;
  $("speed-btn").addEventListener("click", () => {
    const media = document.getElementById("media") as HTMLMediaElement | null;
    if (!media) return;
    speedIdx = (speedIdx + 1) % speeds.length;
    media.playbackRate = speeds[speedIdx];
    $("speed-btn").textContent = speeds[speedIdx] + "×";
  });
  $("fs-btn").addEventListener("click", () => {
    const media = document.getElementById("media") as HTMLMediaElement | null;
    if (!media) return;
    if (document.fullscreenElement) document.exitFullscreen();
    else media.requestFullscreen?.();
  });
  $("reset-view-btn").addEventListener("click", () => {
    resetVideoTransform();
    flashToast("Video view reset");
  });

  // Drag handle between player and transcript
  const handle = $("resize-handle");
  let dragging = false;
  let startY = 0;
  let startH = 0;
  handle.addEventListener("pointerdown", (e) => {
    dragging = true;
    startY = e.clientY;
    const playerWrap = document.querySelector(".player-wrap") as HTMLElement;
    startH = playerWrap.getBoundingClientRect().height;
    handle.classList.add("dragging");
    handle.setPointerCapture(e.pointerId);
  });
  handle.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const delta = e.clientY - startY;
    const newH = Math.max(60, Math.min(window.innerHeight - 200, startH + delta));
    const ws = document.querySelector(".workspace") as HTMLElement;
    ws.style.setProperty("--player-h", newH + "px");
    try { localStorage.setItem("player-h", String(newH)); } catch {}
  });
  handle.addEventListener("pointerup", (e) => {
    dragging = false;
    handle.classList.remove("dragging");
    try { handle.releasePointerCapture(e.pointerId); } catch {}
  });
  handle.addEventListener("dblclick", () => {
    // Double-click to reset to auto-aspect-based size
    const ws = document.querySelector(".workspace") as HTMLElement;
    ws.style.removeProperty("--player-h");
    try { localStorage.removeItem("player-h"); } catch {}
    const job = jobs.find(j => j.id === currentJobId);
    if (job?.videoWidth && job?.videoHeight) applyVideoAspect(job.videoWidth, job.videoHeight);
    else if (job?.isAudioOnly) applyAudioLayout();
    else resetPlayerLayout();
  });

  // Restore user's preferred player height across sessions (clamp to keep transcript usable)
  const stored = (() => { try { return localStorage.getItem("player-h"); } catch { return null; } })();
  if (stored) {
    const h = parseFloat(stored);
    if (isFinite(h) && h >= 60 && h <= window.innerHeight - 200) {
      const ws = document.querySelector(".workspace") as HTMLElement;
      ws.style.setProperty("--player-h", h + "px");
    } else {
      try { localStorage.removeItem("player-h"); } catch {}
    }
  }

  // Mouse-wheel over the player area scales the video element itself.
  const playerWrap = document.querySelector(".player-wrap") as HTMLElement;
  playerWrap.addEventListener("wheel", (e: WheelEvent) => {
    e.preventDefault();
    const factor = e.deltaY > 0 ? 0.92 : 1.08;
    videoScale = Math.max(0.1, Math.min(4, videoScale * factor));
    applyVideoTransform();
    try { localStorage.setItem("video-scale", String(videoScale)); } catch {}
  }, { passive: false });

  // Click-and-drag pans the video. Skip the bottom ~40px so native controls work.
  let panning = false;
  let panStartX = 0, panStartY = 0;
  let panOrigX = 0, panOrigY = 0;
  playerWrap.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const rect = playerWrap.getBoundingClientRect();
    if (e.clientY > rect.bottom - 44) return; // native controls zone
    const target = e.target as HTMLElement;
    // Don't pan if clicking on the controls UI inside the video shadow root — best-effort
    if (target.tagName === "BUTTON" || target.tagName === "INPUT") return;
    panning = true;
    panStartX = e.clientX; panStartY = e.clientY;
    panOrigX = videoX;     panOrigY = videoY;
    playerWrap.setPointerCapture(e.pointerId);
    const m = document.getElementById("media") as HTMLElement | null;
    if (m) m.style.cursor = "grabbing";
    e.preventDefault();
  });
  playerWrap.addEventListener("pointermove", (e) => {
    if (!panning) return;
    videoX = panOrigX + (e.clientX - panStartX);
    videoY = panOrigY + (e.clientY - panStartY);
    applyVideoTransform();
  });
  const endPan = (e: PointerEvent) => {
    if (!panning) return;
    panning = false;
    try { playerWrap.releasePointerCapture(e.pointerId); } catch {}
    try {
      localStorage.setItem("video-x", String(videoX));
      localStorage.setItem("video-y", String(videoY));
    } catch {}
    const m = document.getElementById("media") as HTMLElement | null;
    if (m) m.style.cursor = "grab";
  };
  playerWrap.addEventListener("pointerup", endPan);
  playerWrap.addEventListener("pointercancel", endPan);

  // Double-click on video area resets scale + pan
  playerWrap.addEventListener("dblclick", (e) => {
    const rect = playerWrap.getBoundingClientRect();
    if (e.clientY > rect.bottom - 44) return; // ignore dblclick on controls
    resetVideoTransform();
    flashToast("Video reset");
  });

  // Model change
  $<HTMLSelectElement>("model-select").addEventListener("change", (e) => {
    const newModel = (e.target as HTMLSelectElement).value;
    settings.model = newModel;
    saveSettings();
    const job = jobs.find(j => j.id === currentJobId);
    if (job && job.status !== "done" && job.status !== "transcribing") {
      job.model = newModel;
      saveJobs();
      renderJobList();
    }
  });

  // Export dropdown
  const exportBtn = $("export-btn");
  const exportMenu = $("export-menu");
  exportBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    exportMenu.hidden = !exportMenu.hidden;
  });
  document.addEventListener("click", () => { exportMenu.hidden = true; });
  exportMenu.querySelectorAll("button").forEach(b => {
    b.addEventListener("click", () => {
      const fmt = (b as HTMLButtonElement).dataset.fmt!;
      exportMenu.hidden = true;
      doExport(fmt);
    });
  });

  $("copy-btn").addEventListener("click", doCopy);

  // Transcript search
  $<HTMLInputElement>("transcript-search").addEventListener("input", (e) => {
    const q = (e.target as HTMLInputElement).value.toLowerCase();
    $$("#transcript .t-line").forEach(el => {
      const text = (el.querySelector(".t-text")?.textContent ?? "").toLowerCase();
      el.style.display = !q || text.includes(q) ? "" : "none";
    });
  });

  // Settings modal
  $("open-settings").addEventListener("click", () => { $("settings-modal").hidden = false; });
  $("close-settings").addEventListener("click", () => { $("settings-modal").hidden = true; });
  $("cancel-settings").addEventListener("click", () => { $("settings-modal").hidden = true; });
  $("settings-modal").addEventListener("click", (e) => {
    if ((e.target as HTMLElement).id === "settings-modal") $("settings-modal").hidden = true;
  });
  $("save-settings").addEventListener("click", async () => {
    settings.model = $<HTMLSelectElement>("settings-model").value;
    settings.language = $<HTMLSelectElement>("settings-language").value;
    settings.defaultExportFormat = $<HTMLSelectElement>("settings-format").value;
    await saveSettings();
    populateModelSelectors();
    populateLanguageSelectors();
    $("settings-modal").hidden = true;
    flashToast("Settings saved");
  });

  // Rail actions
  $("rail-delete").addEventListener("click", () => {
    if (currentJobId) deleteJob(currentJobId);
  });
  $("rail-reveal").addEventListener("click", () => {
    const job = jobs.find(j => j.id === currentJobId);
    if (job) window.api.showItemInFolder(job.filePath);
  });

  // User pill — show user data dir
  $("user-pill").addEventListener("click", async () => {
    flashToast("User data lives in app's userData folder");
  });
}

// ============ Go ============
init().catch(err => {
  console.error("[init failed]", err);
  document.body.innerHTML = `<pre style="padding:20px;color:#f87171;">Init failed: ${err?.message ?? err}</pre>`;
});
