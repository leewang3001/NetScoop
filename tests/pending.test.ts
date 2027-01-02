import { describe, expect, it } from 'vitest';
import {
  MAX_PENDING_ITEMS,
  PENDING_BATCH_LIMIT,
  addPendingItems,
  clearPendingItems,
  normalizePendingItems,
  pendingPersistItems,
  removePendingItem,
  takePendingBatch,
} from '../src/core/pending';
import type { PendingItem } from '../src/core/types';

function input(url: string, patch: Partial<{ normalizedUrl: string; source: 'clipboard' | 'manual' | 'batch' | 'scoop'; fromClipboardSeq: number }> = {}) {
  return { url, normalizedUrl: `https://example.com/${url}`, source: 'clipboard' as const, ...patch };
}

describe('pending scoop list helpers', () => {
  it('appends in insertion order and de-duplicates within the batch and against existing items', () => {
    let seq = 0;
    const opts = { now: () => 1000, idGen: () => `p${++seq}`, maxTotal: 10 };
    const first = addPendingItems([], [input('a'), input('b'), input('a')], opts);
    expect(first.added).toBe(2);
    expect(first.accepted.map((i) => i.url)).toEqual(['a', 'b']);
    expect(first.items.map((i) => i.id)).toEqual(['p1', 'p2']);
    expect(first.items.every((i) => i.addedAt === 1000 && i.source === 'clipboard')).toBe(true);
    expect(first.rejected).toEqual([{ url: 'a', reason: '已在待扫货列表中，忽略重复' }]);

    const second = addPendingItems(first.items, [input('b'), input('c')], opts);
    expect(second.added).toBe(1);
    expect(second.items.map((i) => i.url)).toEqual(['a', 'b', 'c']);
    expect(second.rejected[0].reason).toContain('已在待扫货列表中');
  });

  it('keeps items when the total limit is reached and reports the overflow', () => {
    let seq = 0;
    const opts = { now: () => 5000, idGen: () => `x${++seq}`, maxTotal: 2 };
    const res = addPendingItems([], [input('a'), input('b'), input('c'), input('d')], opts);
    expect(res.added).toBe(2);
    expect(res.items.map((i) => i.url)).toEqual(['a', 'b']);
    expect(res.rejected.map((r) => r.url)).toEqual(['c', 'd']);
    expect(res.rejected[0].reason).toContain('待扫货列表已满');
    expect(MAX_PENDING_ITEMS).toBe(500);
  });

  it('removes and clears items', () => {
    const { items } = addPendingItems([], [input('a'), input('b')], { now: () => 1, idGen: (() => { let n = 0; return () => `id${++n}`; })() });
    const afterRemove = removePendingItem(items, 'id1');
    expect(afterRemove.map((i) => i.url)).toEqual(['b']);
    expect(removePendingItem(items, 'missing')).toHaveLength(2);
    expect(clearPendingItems()).toEqual([]);
  });

  it('takes at most 20 items per scoop and leaves the remainder in order', () => {
    const items: PendingItem[] = Array.from({ length: 25 }, (_, i) => ({
      id: `p${i}`,
      url: `https://example.com/${i}`,
      normalizedUrl: `https://example.com/${i}`,
      addedAt: i,
      source: 'clipboard',
    }));
    expect(PENDING_BATCH_LIMIT).toBe(20);
    const { batch, remaining } = takePendingBatch(items, 20);
    expect(batch).toHaveLength(20);
    expect(batch[0].id).toBe('p0');
    expect(batch[19].id).toBe('p19');
    expect(remaining).toHaveLength(5);
    expect(remaining[0].id).toBe('p20');
    expect(takePendingBatch(items, 0)).toEqual({ batch: [], remaining: items });
    expect(takePendingBatch(items, 500).batch).toHaveLength(25);
  });

  it('redacts sensitive query params for persistence and restores without crashing on malformed data', () => {
    const items: PendingItem[] = [
      { id: 'a', url: 'https://example.com/v?token=SECRET123&v=keep1', normalizedUrl: 'https://example.com/v?token=SECRET123&v=keep1', addedAt: 1, source: 'clipboard', fromClipboardSeq: 7 },
      { id: 'b', url: 'https://example.com/plain', normalizedUrl: 'https://example.com/plain', addedAt: 2, source: 'manual' },
    ];
    const persisted = pendingPersistItems(items);
    const json = JSON.stringify(persisted);
    expect(json).not.toContain('SECRET123');
    expect(persisted[0].url).toContain('token=REDACTED');
    expect(persisted[0].url).toContain('v=keep1');
    expect(persisted[0].fromClipboardSeq).toBe(7);
    expect(json).toContain('fromClipboardSeq');

    const normalized = normalizePendingItems([
      ...persisted,
      { id: 'dup', url: 'https://example.com/plain', normalizedUrl: 'https://example.com/plain', addedAt: 3, source: 'manual' },
      { url: 123 },
      null,
      'junk',
      { url: 'https://example.com/defaults' },
    ]);
    expect(normalized.map((i) => i.id)).toEqual(['a', 'b', normalized[2].id]);
    expect(normalized[2].source).toBe('manual');
    expect(normalized[2].addedAt).toBeGreaterThan(0);
    expect(normalized[0].url).toContain('token=REDACTED');
    expect(normalizePendingItems({ not: 'an array' })).toEqual([]);
  });
});
