/// <reference lib="webworker" />
import { pipeline, env, type AutomaticSpeechRecognitionPipeline } from "@xenova/transformers";

declare const self: DedicatedWorkerGlobalScope;

env.allowRemoteModels = true;
env.allowLocalModels = false;
env.useBrowserCache = true;

let transcriber: AutomaticSpeechRecognitionPipeline | null = null;
let transcriberModel: string | null = null;

// Strip chunks to plain JSON-safe objects (Whisper returns Tensor-bearing structs
// that can't cross the worker boundary).
function safeChunks(chunks: any[]): { start: number; end: number; text: string }[] {
  if (!Array.isArray(chunks)) return [];
  return chunks.map((c) => ({
    start: Number(c?.timestamp?.[0] ?? 0),
    end:   Number(c?.timestamp?.[1] ?? 0),
    text:  String(c?.text ?? ""),
  }));
}

function safeProgress(p: any) {
  return {
    status:   p?.status,
    file:     p?.file,
    name:     p?.name,
    progress: typeof p?.progress === "number" ? p.progress : undefined,
    loaded:   typeof p?.loaded   === "number" ? p.loaded   : undefined,
    total:    typeof p?.total    === "number" ? p.total    : undefined,
  };
}

self.addEventListener("message", async (e: MessageEvent) => {
  const msg = e.data;
  try {
    if (msg.type === "transcribe") {
      const { jobId, audio, duration, modelName, language } = msg;

      if (!transcriber || transcriberModel !== modelName) {
        transcriber = null;
        transcriberModel = null;
        self.postMessage({ jobId, type: "model_loading", model: modelName });
        transcriber = await pipeline("automatic-speech-recognition", modelName, {
          progress_callback: (p: any) => {
            self.postMessage({ jobId, type: "model_progress", info: safeProgress(p) });
          },
        });
        transcriberModel = modelName;
        self.postMessage({ jobId, type: "model_loaded" });
      }

      const result: any = await transcriber(audio, {
        chunk_length_s: 30,
        stride_length_s: 5,
        return_timestamps: true,
        language: language || undefined,
        task: "transcribe",
        callback_function: (chunks: any[]) => {
          self.postMessage({ jobId, type: "chunks", chunks: safeChunks(chunks), duration });
        },
      });

      self.postMessage({
        jobId,
        type: "done",
        result: {
          text: String(result?.text ?? ""),
          chunks: safeChunks(result?.chunks ?? []),
        },
      });
    }
  } catch (err: any) {
    self.postMessage({ jobId: msg?.jobId, type: "error", message: err?.message ?? String(err) });
  }
});

self.postMessage({ type: "ready" });
