// File naming: tokens, Windows-safe sanitisation and collision-free allocation.
import { join } from 'node:path';

export const DEFAULT_NAMING_TEMPLATE = '{title}_{resolution}';
export const MAX_BASE_NAME_LENGTH = 80;

/** Remove characters invalid on Windows, normalise whitespace and trim length. */
export function sanitizeFileComponent(input: string | undefined | null, fallback = 'video', maxLength = MAX_BASE_NAME_LENGTH): string {
  let s = String(input ?? '');
  try {
    s = s.normalize('NFKC');
  } catch {
    /* keep original */
  }
  s = s
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  s = s.replace(/[. ]+$/g, '');
  const reserved = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i.test(s);
  if (reserved) s = `_${s}`;
  if (s === '' || s === '.' || s === '..') s = fallback;
  if (s.length > maxLength) {
    s = s.slice(0, maxLength).replace(/[. ]+$/g, '');
  }
  return s || fallback;
}

export function isReservedWindowsName(name: string): boolean {
  const base = name.split('.')[0]?.trim().toUpperCase() ?? '';
  return /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(base);
}

export function cleanExtension(ext: string, fallback = 'bin'): string {
  const cleaned = String(ext ?? '')
    .trim()
    .replace(/^\.+/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  return cleaned || fallback;
}

export interface NamingContext {
  title?: string;
  site?: string;
  id?: string;
  height?: number;
  width?: number;
  audioOnly?: boolean;
  ext: string;
  date?: Date;
}

/** Human-facing resolution label: `1080p`, `720p`, or `audio` for audio-only. */
export function resolutionLabel(ctx: Pick<NamingContext, 'height' | 'audioOnly' | 'width'>): string {
  if (ctx.audioOnly && !ctx.height) return 'audio';
  if (ctx.height && ctx.height > 0) return `${Math.round(ctx.height)}p`;
  if (ctx.width && ctx.width > 0) return `${Math.round(ctx.width)}p`;
  return 'video';
}

const KNOWN_TOKENS = new Set(['title', 'resolution', 'site', 'id', 'height', 'date', 'ext']);

/**
 * Build the base file name (without extension) from a template.
 * Supported tokens: {title} {resolution} {site} {id} {height} {date} {ext}.
 */
export function buildBaseName(template: string | undefined, ctx: NamingContext): string {
  const tpl = String(template || DEFAULT_NAMING_TEMPLATE);
  const date = ctx.date ?? new Date();
  const values: Record<string, string> = {
    title: sanitizeFileComponent(ctx.title || 'video', 'video', 1000),
    resolution: resolutionLabel(ctx),
    site: sanitizeFileComponent(ctx.site || '', '', 1000) || 'netscoop',
    id: sanitizeFileComponent(ctx.id || '', '', 1000) || '',
    height: ctx.height ? String(Math.round(ctx.height)) : '',
    date: `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`,
    ext: cleanExtension(ctx.ext),
  };
  const replaced = tpl.replace(/\{([a-zA-Z]+)\}/g, (m, name: string) => {
    const key = name.toLowerCase();
    if (!KNOWN_TOKENS.has(key)) return m;
    return values[key] ?? '';
  });
  let base = replaced.replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_').replace(/\s+/g, ' ').replace(/_{2,}/g, '_').trim();
  base = base.replace(/^[. ]+|[. ]+$/g, '');
  if (!base) base = sanitizeFileComponent(ctx.title || ctx.site || 'video');
  return sanitizeFileComponent(base, 'video');
}

export function buildFileName(template: string | undefined, ctx: NamingContext): string {
  return `${buildBaseName(template, ctx)}.${cleanExtension(ctx.ext)}`;
}

/**
 * Allocates unique file paths. Never overwrites: first free name is base.ext,
 * then base-2.ext, base-3.ext ... (case-insensitive, Windows semantics).
 * Names handed out but not yet finalised are tracked in `reserved`.
 */
export class FileNameAllocator {
  private readonly reserved = new Set<string>();

  constructor(private readonly exists: (absolutePath: string) => boolean) {}

  allocate(directory: string, baseName: string, ext: string): string {
    const base = sanitizeFileComponent(baseName, 'video');
    const extension = cleanExtension(ext);
    for (let n = 1; n < 100000; n += 1) {
      const fileName = n === 1 ? `${base}.${extension}` : `${base}-${n}.${extension}`;
      const fullPath = join(directory, fileName);
      const key = fullPath.toLowerCase();
      if (this.reserved.has(key)) continue;
      if (this.exists(fullPath)) continue;
      this.reserved.add(key);
      return fullPath;
    }
    throw new Error(`无法为 ${base}.${extension} 分配唯一文件名`);
  }

  release(fullPath: string): void {
    this.reserved.delete(fullPath.toLowerCase());
  }

  isReserved(fullPath: string): boolean {
    return this.reserved.has(fullPath.toLowerCase());
  }
}
