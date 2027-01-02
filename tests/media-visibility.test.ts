import { describe, expect, it } from 'vitest';
import type { Candidate } from '../src/core/types';
import { getMediaVisibility } from '../src/shared/media-visibility';

function candidate(id: string, main: boolean | undefined, extra: Partial<Candidate> = {}): Candidate {
  return {
    id,
    source: 'html',
    engine: 'direct',
    kind: 'video',
    pageUrl: 'https://example.com/watch/1',
    drm: false,
    drmSignals: [],
    confidence: main === false ? 0.55 : 0.88,
    context: { referer: 'https://example.com/watch/1', session: 'analysis' },
    variants: [{ id: `${id}-v1`, url: `https://example.com/${id}.mp4`, kind: 'video', ext: 'mp4', container: 'mp4' }],
    ...(main === undefined ? {} : { main }),
    ...extra,
  };
}

describe('getMediaVisibility: candidate filter row and toggle reachability', () => {
  it('default (showAllMedia=false) hides filtered candidates and shows the show-all button with count', () => {
    const cands = [candidate('main', true), candidate('ad', false), candidate('audio', false)];
    const v = getMediaVisibility(cands, false);
    expect(v.visible.map((c) => c.id)).toEqual(['main']);
    expect(v.filteredCount).toBe(2);
    expect(v.hiddenCount).toBe(2);
    expect(v.showFilterRow).toBe(true);
    expect(v.toggleLabel).toBe('显示全部媒体（含 2 个被过滤项）');
    expect(v.filterNote).toContain('已过滤 2 个');
    expect(v.filterNote).toContain('默认仅显示主媒体');
    expect(v.emptyMainNote).toBeUndefined();
  });

  it('expanded (showAllMedia=true) still renders the toggle button ("仅显示主媒体") so the main-only view stays reachable', () => {
    const cands = [candidate('main', true), candidate('ad', false)];
    const v = getMediaVisibility(cands, true);
    // Even though nothing is hidden while expanded, the row/button must stay rendered.
    expect(v.showFilterRow).toBe(true);
    expect(v.visible.map((c) => c.id)).toEqual(['main', 'ad']);
    expect(v.hiddenCount).toBe(0);
    expect(v.filteredCount).toBe(1);
    expect(v.toggleLabel).toBe('仅显示主媒体');
    expect(v.filterNote).toContain('当前显示全部媒体');
    expect(v.filterNote).toContain('已过滤');
  });

  it('mounts the toggle row while expanded even when a task has no filtered candidates (setting can be switched back)', () => {
    const v = getMediaVisibility([candidate('main', true)], true);
    expect(v.showFilterRow).toBe(true);
    expect(v.toggleLabel).toBe('仅显示主媒体');
    expect(v.filteredCount).toBe(0);
    expect(v.visible).toHaveLength(1);
  });

  it('no filter row for a plain main-only task in the default view', () => {
    const v = getMediaVisibility([candidate('main', true)], false);
    expect(v.showFilterRow).toBe(false);
    expect(v.filterNote).toBe('');
    expect(v.visible).toHaveLength(1);
  });

  it('all-filtered task: collapsed view shows no candidates and a hint pointing at "显示全部媒体"', () => {
    const cands = [candidate('ad', false), candidate('audio', false)];
    const v = getMediaVisibility(cands, false);
    expect(v.visible).toHaveLength(0);
    expect(v.showFilterRow).toBe(true);
    expect(v.toggleLabel).toBe('显示全部媒体（含 2 个被过滤项）');
    expect(v.emptyMainNote).toContain('不会自动下载');
    expect(v.emptyMainNote).toContain('显示全部媒体');
  });

  it('all-filtered task: expanded view shows the filtered candidates (badged by the renderer) instead of an empty-list hint', () => {
    const cands = [candidate('ad', false), candidate('audio', false)];
    const v = getMediaVisibility(cands, true);
    expect(v.visible.map((c) => c.id)).toEqual(['ad', 'audio']);
    expect(v.visible.every((c) => c.main === false)).toBe(true);
    expect(v.showFilterRow).toBe(true);
    expect(v.toggleLabel).toBe('仅显示主媒体');
    // The candidate list is not empty once expanded, so the "no main media" hint is only
    // rendered in the collapsed view (which is where it must point at "显示全部媒体").
    expect(v.emptyMainNote).toBeUndefined();
    expect(v.filterNote).toContain('当前显示全部媒体');
    expect(v.filterNote).toContain('已过滤');
  });

  it('treats legacy candidates without the main field as main (visible by default)', () => {
    const cands = [candidate('legacy', undefined), candidate('ad', false)];
    const v = getMediaVisibility(cands, false);
    expect(v.visible.map((c) => c.id)).toEqual(['legacy']);
    expect(v.filteredCount).toBe(1);
  });
});
