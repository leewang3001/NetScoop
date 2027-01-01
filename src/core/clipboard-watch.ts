// Clipboard text watcher core: sequence-number driven, with baseline on enable, URL-only
// filtering, ≤100KB limit and debounce. The Electron layer feeds raw samples into feed().
import { extractUrls } from './url';

export interface ClipboardSample {
  /** Windows clipboard sequence number (or a synthetic incrementing number in fallback mode). */
  seq: number;
  text: string;
  at?: number;
}

export const CLIPBOARD_MAX_BYTES = 100 * 1024;

export type ClipboardTimer = ReturnType<typeof setTimeout>;

export interface ClipboardWatcherOptions {
  debounceMs?: number;
  maxBytes?: number;
  onText: (text: string, info: { seq: number; at: number }) => void;
  now?: () => number;
}

export interface ClipboardWatcherState {
  baselined: boolean;
  lastSeq: number | null;
  pendingSeq: number | null;
  emittedSeq: number | null;
}

/**
 * Feed clipboard samples; emits debounced text only when it contains at least one http(s)
 * URL, is ≤ maxBytes, and comes from a new sequence number. The first sample after start()
 * establishes the baseline and is never emitted. Re-copying the same URL produces a new
 * sequence number and therefore triggers again.
 */
export class ClipboardWatcher {
  private readonly debounceMs: number;
  private readonly maxBytes: number;
  private readonly onText: ClipboardWatcherOptions['onText'];
  private readonly now: () => number;
  private baselined = false;
  private lastSeq: number | null = null;
  private pending: { seq: number; text: string; at: number } | null = null;
  private timer: ClipboardTimer | null = null;
  private emittedSeq: number | null = null;
  private lastText: string | null = null;

  constructor(options: ClipboardWatcherOptions) {
    this.debounceMs = Math.max(0, options.debounceMs ?? 250);
    this.maxBytes = options.maxBytes ?? CLIPBOARD_MAX_BYTES;
    this.onText = options.onText;
    this.now = options.now ?? (() => Date.now());
  }

  /** Establish a baseline from the current clipboard without processing it. */
  start(sample: { seq: number; text: string } | null): void {
    this.baselined = true;
    this.lastSeq = sample ? sample.seq : null;
    this.lastText = sample ? sample.text : null;
    this.clearPending();
  }

  /** Stop watching; discards pending debounce state. */
  stop(): void {
    this.baselined = false;
    this.clearPending();
    this.lastSeq = null;
  }

  get state(): ClipboardWatcherState {
    return {
      baselined: this.baselined,
      lastSeq: this.lastSeq,
      pendingSeq: this.pending?.seq ?? null,
      emittedSeq: this.emittedSeq,
    };
  }

  feed(sample: ClipboardSample): void {
    if (!this.baselined) {
      // Implicit baseline: never process the pre-existing clipboard.
      this.start(sample);
      return;
    }
    if (this.lastSeq !== null && sample.seq === this.lastSeq) return;
    this.lastSeq = sample.seq;
    const text = typeof sample.text === 'string' ? sample.text : '';
    this.lastText = text;
    const bytes = Buffer.byteLength(text, 'utf8');
    if (!text || bytes > this.maxBytes) {
      this.clearPending();
      return;
    }
    if (extractUrls(text, 1).entries.length === 0) {
      this.clearPending();
      return;
    }
    const at = sample.at ?? this.now();
    this.pending = { seq: sample.seq, text, at };
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), this.debounceMs);
  }

  /** Emit the pending sample immediately (used by tests and before shutdown). */
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const pending = this.pending;
    this.pending = null;
    if (!pending) return;
    if (this.emittedSeq !== null && pending.seq === this.emittedSeq) return;
    this.emittedSeq = pending.seq;
    this.onText(pending.text, { seq: pending.seq, at: pending.at });
  }

  private clearPending(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending = null;
  }
}
