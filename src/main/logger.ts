// File + in-memory logger with redaction (cookies, tokens, signed URLs never hit disk/logs).
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { redactLogLine } from '../core/redact';
import type { LogEntry, LogLevel } from '../core/types';

const MAX_MEMORY_ENTRIES = 300;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const KEEP_ROTATED = 3;

export class Logger {
  readonly dir: string;
  readonly file: string;
  private entries: LogEntry[] = [];
  private nextId = 1;
  private onChange?: () => void;

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'logs');
    mkdirSync(this.dir, { recursive: true });
    this.file = join(this.dir, 'netscoop.log');
  }

  setOnChange(cb: () => void): void {
    this.onChange = cb;
  }

  log(level: LogLevel, message: string): void {
    const redacted = redactLogLine(message).text;
    const entry: LogEntry = { id: this.nextId++, at: Date.now(), level, message: redacted };
    this.entries.push(entry);
    if (this.entries.length > MAX_MEMORY_ENTRIES) this.entries.splice(0, this.entries.length - MAX_MEMORY_ENTRIES);
    try {
      this.rotateIfNeeded();
      appendFileSync(this.file, `${new Date(entry.at).toISOString()} [${level.toUpperCase()}] ${redacted}\n`, 'utf8');
    } catch {
      // Logging must never crash the app.
    }
    this.onChange?.();
  }

  debug(message: string): void {
    this.log('debug', message);
  }
  info(message: string): void {
    this.log('info', message);
  }
  warn(message: string): void {
    this.log('warn', message);
  }
  error(message: string): void {
    this.log('error', message);
  }

  /** Newest last (ascending by time). */
  list(): LogEntry[] {
    return this.entries.map((e) => ({ ...e }));
  }

  private rotateIfNeeded(): void {
    if (!existsSync(this.file)) return;
    if (statSync(this.file).size < MAX_FILE_BYTES) return;
    for (let i = KEEP_ROTATED - 1; i >= 1; i -= 1) {
      const from = `${this.file}.${i}`;
      const to = `${this.file}.${i + 1}`;
      if (existsSync(from)) renameSync(from, to);
    }
    renameSync(this.file, `${this.file}.1`);
  }
}
