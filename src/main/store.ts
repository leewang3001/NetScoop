// Atomic JSON persistence for settings / jobs / history under %APPDATA%\NetScoop.
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export class JsonStore {
  readonly dir: string;

  constructor(dataDir: string) {
    this.dir = join(dataDir);
    mkdirSync(this.dir, { recursive: true });
  }

  path(file: string): string {
    return join(this.dir, file);
  }

  /** Read a JSON file; falls back to `<file>.bak` when the main file is missing/corrupt. */
  read<T>(file: string): T | null {
    const main = this.path(file);
    const bak = `${main}.bak`;
    for (const candidate of [main, bak]) {
      if (!existsSync(candidate)) continue;
      try {
        return JSON.parse(readFileSync(candidate, 'utf8')) as T;
      } catch {
        // try next candidate
      }
    }
    return null;
  }

  /** Write atomically: previous content → .bak, new content → .tmp → rename over target. */
  write(file: string, value: unknown): void {
    const target = this.path(file);
    const tmp = `${target}.tmp`;
    const bak = `${target}.bak`;
    const json = JSON.stringify(value);
    writeFileSync(tmp, json, 'utf8');
    if (existsSync(target)) {
      try {
        copyFileSync(target, bak);
      } catch {
        // A failed backup must not block the write.
      }
    }
    renameSync(tmp, target);
  }

  remove(file: string): void {
    rmSync(this.path(file), { force: true });
    rmSync(this.path(`${file}.bak`), { force: true });
  }
}
