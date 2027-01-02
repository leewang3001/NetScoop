import type { Candidate } from '../core/types';

/**
 * Pure view-model for the job candidate list: which candidates are visible and what the
 * "show all media" control should say. Kept free of DOM so it can be unit-tested directly
 * (see tests/media-visibility.test.ts).
 *
 * Contract:
 *  - default (showAllMedia=false): only main candidates (main !== false) are visible and a
 *    "显示全部媒体" button is rendered when at least one candidate was filtered.
 *  - expanded (showAllMedia=true): every candidate is visible AND the toggle button is still
 *    rendered ("仅显示主媒体"), so the main-only branch is always reachable again.
 *  - when no main candidate is visible the hint explains why nothing is auto-downloaded and
 *    points at the toggle / filtered candidates.
 */
export interface MediaVisibility {
  showAllMedia: boolean;
  visible: Candidate[];
  /** Number of candidates classified as non-main (main === false) in this task. */
  filteredCount: number;
  /** Number of candidates currently hidden in the default main-only view. */
  hiddenCount: number;
  /** Whether the filter row + toggle button should be rendered. */
  showFilterRow: boolean;
  /** Text shown in the filter row (empty string when nothing to report). */
  filterNote: string;
  /** Label for the toggle button. */
  toggleLabel: string;
  /** Hint shown when no visible candidate remains (collapsed view of an all-filtered task); undefined otherwise. */
  emptyMainNote?: string;
}

export function getMediaVisibility(candidates: Candidate[], showAllMedia: boolean): MediaVisibility {
  const filteredCount = candidates.filter((c) => c.main === false).length;
  const visible = showAllMedia ? candidates : candidates.filter((c) => c.main !== false);
  const hiddenCount = candidates.length - visible.length;
  const showFilterRow = filteredCount > 0 || showAllMedia;

  let filterNote = '';
  if (showAllMedia) {
    filterNote =
      filteredCount > 0
        ? `已过滤 ${filteredCount} 个疑似广告/推荐/无关媒体；当前显示全部媒体，被过滤项标有“已过滤”徽标。`
        : '当前显示全部媒体（本任务没有被过滤的候选）。';
  } else if (filteredCount > 0) {
    filterNote = `已过滤 ${filteredCount} 个疑似广告/推荐/无关媒体（默认仅显示主媒体）。`;
  }

  const toggleLabel = showAllMedia ? '仅显示主媒体' : `显示全部媒体（含 ${filteredCount} 个被过滤项）`;

  let emptyMainNote: string | undefined;
  if (visible.length === 0) {
    emptyMainNote = showAllMedia
      ? '未找到高置信度的主媒体（其余候选均被判定为广告/推荐/无关音频），因此不会自动下载；如确认需要，请从上方标有“已过滤”的候选中手动选择。'
      : '未找到高置信度的主媒体（其余候选均被判定为广告/推荐/无关音频），因此不会自动下载。请点击上方“显示全部媒体”查看并手动选择需要的候选。';
  }

  return { showAllMedia, visible, filteredCount, hiddenCount, showFilterRow, filterNote, toggleLabel, emptyMainNote };
}
