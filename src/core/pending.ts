// Pending "scoop" list (待扫货列表): pure helpers for adding, de-duplicating, limiting,
// taking a batch of up to 20 URLs and preparing items for persistence.
import { redactPersistedUrl } from './state';
import type { PendingItem, PendingSource } from './types';

export const PENDING_SCHEMA_VERSION = 1;
export const MAX_PENDING_ITEMS = 500;
/** Per-scoop batch limit; mirrors the 20-URL batch cap. */
export const PENDING_BATCH_LIMIT = 20;

export interface PendingEntryInput {
  url: string;
  normalizedUrl: string;
  source: PendingSource;
  fromClipboardSeq?: number;
}

export interface AddPendingResult {
  items: PendingItem[];
  added: number;
  accepted: PendingItem[];
  rejected: Array<{ url: string; reason: string }>;
}

export interface AddPendingOptions {
  now?: () => number;
  idGen?: () => string;
  maxTotal?: number;
}

/**
 * Append new URLs to the pending list: de-duplicate within the batch and against the
 * existing list, keep insertion order, and reject items beyond the total cap. Rejected
 * URLs are reported so the UI can tell the user why something was not added.
 */
export function addPendingItems(existing: PendingItem[], inputs: PendingEntryInput[], opts: AddPendingOptions = {}): AddPendingResult {
  const now = opts.now ?? Date.now;
  const idGen = opts.idGen ?? (() => `${now()}-${Math.random().toString(36).slice(2, 10)}`);
  const maxTotal = opts.maxTotal ?? MAX_PENDING_ITEMS;
  const items = [...existing];
  const seen = new Set(existing.map((i) => i.normalizedUrl));
  const accepted: PendingItem[] = [];
  const rejected: Array<{ url: string; reason: string }> = [];
  for (const input of inputs) {
    if (!input?.url || !input.normalizedUrl) continue;
    if (seen.has(input.normalizedUrl)) {
      rejected.push({ url: input.url, reason: '已在待扫货列表中，忽略重复' });
      continue;
    }
    if (items.length >= maxTotal) {
      rejected.push({ url: input.url, reason: `待扫货列表已满（${maxTotal} 个），请先清理` });
      continue;
    }
    const item: PendingItem = {
      id: idGen(),
      url: input.url,
      normalizedUrl: input.normalizedUrl,
      addedAt: now(),
      source: input.source,
      ...(input.fromClipboardSeq !== undefined ? { fromClipboardSeq: input.fromClipboardSeq } : {}),
    };
    seen.add(input.normalizedUrl);
    items.push(item);
    accepted.push(item);
  }
  return { items, added: accepted.length, accepted, rejected };
}

export function removePendingItem(items: PendingItem[], id: string): PendingItem[] {
  return items.filter((i) => i.id !== id);
}

export function clearPendingItems(): PendingItem[] {
  return [];
}

/** Take the first `limit` items for one scoop; the remainder stays for the next scoop. */
export function takePendingBatch(items: PendingItem[], limit: number = PENDING_BATCH_LIMIT): { batch: PendingItem[]; remaining: PendingItem[] } {
  const n = Math.max(0, Math.min(limit, items.length));
  return { batch: items.slice(0, n), remaining: items.slice(n) };
}

export interface PendingPersistItem extends PendingItem {
  redacted?: boolean;
}

/** Persistable form: function/query secrets are redacted; display URL is also redacted. */
export function pendingPersistItems(items: PendingItem[]): PendingItem[] {
  return items.map((i) => ({
    ...i,
    url: redactPersistedUrl(i.url),
    normalizedUrl: redactPersistedUrl(i.normalizedUrl),
  }));
}

/** Normalise items loaded from pending.json; malformed entries are dropped. */
export function normalizePendingItems(raw: unknown): PendingItem[] {
  if (!Array.isArray(raw)) return [];
  const out: PendingItem[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Partial<PendingItem>;
    if (typeof e.url !== 'string' || !e.url) continue;
    const normalizedUrl = typeof e.normalizedUrl === 'string' && e.normalizedUrl ? e.normalizedUrl : e.url;
    if (seen.has(normalizedUrl)) continue;
    const source: PendingSource = e.source === 'clipboard' || e.source === 'manual' || e.source === 'batch' || e.source === 'scoop' ? e.source : 'manual';
    seen.add(normalizedUrl);
    out.push({
      id: typeof e.id === 'string' && e.id ? e.id : `${Date.now()}-${out.length}`,
      url: e.url,
      normalizedUrl,
      addedAt: typeof e.addedAt === 'number' ? e.addedAt : Date.now(),
      source,
      ...(typeof e.fromClipboardSeq === 'number' ? { fromClipboardSeq: e.fromClipboardSeq } : {}),
    });
  }
  return out;
}
