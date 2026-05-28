export type JobStatus = "queued" | "extracting" | "transcribing" | "done" | "error";

export interface Job {
  id: string;
  filePath: string;
  fileName: string;
  displayName?: string | null;
  fileSize: number;
  durationSec: number | null;
  videoWidth?: number | null;
  videoHeight?: number | null;
  isAudioOnly?: boolean;
  status: JobStatus;
  progress: number;
  error: string | null;
  createdAt: number;
  completedAt: number | null;
  model: string;
  language: string | null;
  autoExport?: { format: string; outputDir: string | "source" } | null;
  exportedPath?: string | null;
}

export interface Segment {
  start: number;
  end: number;
  text: string;
  speaker?: string;
}

export interface Transcript {
  jobId: string;
  segments: Segment[];
  fullText: string;
  language: string | null;
}

export interface Settings {
  model: string;
  language: string;
  defaultExportFormat: string;
}

export interface PickedFile {
  filePath: string;
  fileName: string;
  size: number;
}
