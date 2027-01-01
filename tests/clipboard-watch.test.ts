import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLIPBOARD_MAX_BYTES, ClipboardWatcher } from '../src/core/clipboard-watch';

describe('ClipboardWatcher', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('never emits the baseline clipboard contents on start', () => {
    const emitted: string[] = [];
    const w = new ClipboardWatcher({ debounceMs: 250, onText: (t) => emitted.push(t) });
    w.start({ seq: 10, text: 'https://example.com/old' });
    expect(w.state.baselined).toBe(true);
    w.feed({ seq: 10, text: 'https://example.com/old' });
    vi.advanceTimersByTime(1000);
    expect(emitted).toEqual([]);
  });

  it('treats the first feed without start() as baseline', () => {
    const emitted: string[] = [];
    const w = new ClipboardWatcher({ debounceMs: 100, onText: (t) => emitted.push(t) });
    w.feed({ seq: 1, text: 'https://example.com/old' });
    vi.advanceTimersByTime(1000);
    expect(emitted).toEqual([]);
    w.feed({ seq: 2, text: 'https://example.com/new' });
    vi.advanceTimersByTime(100);
    expect(emitted).toEqual(['https://example.com/new']);
  });

  it('ignores samples without URLs and non-URL text', () => {
    const emitted: string[] = [];
    const w = new ClipboardWatcher({ debounceMs: 100, onText: (t) => emitted.push(t) });
    w.start(null);
    w.feed({ seq: 1, text: 'just some text' });
    w.feed({ seq: 2, text: '' });
    vi.advanceTimersByTime(500);
    expect(emitted).toEqual([]);
  });

  it('ignores text larger than 100KB even if it contains a URL', () => {
    const emitted: string[] = [];
    const w = new ClipboardWatcher({ debounceMs: 100, onText: (t) => emitted.push(t) });
    w.start(null);
    const big = 'https://example.com/x ' + 'a'.repeat(CLIPBOARD_MAX_BYTES + 10);
    w.feed({ seq: 1, text: big });
    vi.advanceTimersByTime(1000);
    expect(emitted).toEqual([]);
  });

  it('debounces rapid sequence changes, emitting only the latest sample', () => {
    const emitted: Array<{ text: string; seq: number }> = [];
    const w = new ClipboardWatcher({ debounceMs: 250, onText: (t, info) => emitted.push({ text: t, seq: info.seq }) });
    w.start(null);
    w.feed({ seq: 1, text: 'https://example.com/1' });
    vi.advanceTimersByTime(100);
    w.feed({ seq: 2, text: 'https://example.com/2' });
    vi.advanceTimersByTime(100);
    w.feed({ seq: 3, text: 'https://example.com/3' });
    vi.advanceTimersByTime(249);
    expect(emitted).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(emitted).toEqual([{ text: 'https://example.com/3', seq: 3 }]);
    // A stale timer from the earlier samples must not fire again.
    vi.advanceTimersByTime(5000);
    expect(emitted).toHaveLength(1);
  });

  it('re-triggers when the same URL is copied again (new sequence number)', () => {
    const emitted: Array<{ text: string; seq: number }> = [];
    const w = new ClipboardWatcher({ debounceMs: 100, onText: (t, info) => emitted.push({ text: t, seq: info.seq }) });
    w.start({ seq: 1, text: 'https://example.com/x' });
    w.feed({ seq: 2, text: 'https://example.com/x' });
    vi.advanceTimersByTime(100);
    expect(emitted).toHaveLength(1);
    // The same sequence number is never emitted twice.
    w.feed({ seq: 2, text: 'https://example.com/x' });
    vi.advanceTimersByTime(100);
    expect(emitted).toHaveLength(1);
    // Copying the same URL again bumps the clipboard sequence number.
    w.feed({ seq: 3, text: 'https://example.com/x' });
    vi.advanceTimersByTime(100);
    expect(emitted).toHaveLength(2);
    expect(emitted[1].seq).toBe(3);
  });

  it('drops a pending sample when a later non-URL copy supersedes it', () => {
    const emitted: string[] = [];
    const w = new ClipboardWatcher({ debounceMs: 200, onText: (t) => emitted.push(t) });
    w.start(null);
    w.feed({ seq: 1, text: 'https://example.com/x' });
    vi.advanceTimersByTime(100);
    w.feed({ seq: 2, text: 'plain text now' });
    vi.advanceTimersByTime(1000);
    expect(emitted).toEqual([]);
  });

  it('supports batch text with multiple URLs', () => {
    const emitted: string[] = [];
    const w = new ClipboardWatcher({ debounceMs: 50, onText: (t) => emitted.push(t) });
    w.start(null);
    w.feed({ seq: 5, text: 'https://a.test/1\nhttps://a.test/2' });
    vi.advanceTimersByTime(50);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toContain('https://a.test/2');
  });

  it('flush() emits immediately and stop() discards pending state', () => {
    const emitted: string[] = [];
    const w = new ClipboardWatcher({ debounceMs: 500, onText: (t) => emitted.push(t) });
    w.start(null);
    w.feed({ seq: 1, text: 'https://example.com/x' });
    w.flush();
    expect(emitted).toEqual(['https://example.com/x']);
    w.feed({ seq: 2, text: 'https://example.com/y' });
    w.stop();
    vi.advanceTimersByTime(1000);
    expect(emitted).toHaveLength(1);
    expect(w.state.baselined).toBe(false);
  });
});
