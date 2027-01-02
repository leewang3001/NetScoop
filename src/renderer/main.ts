import './style.css';
import type { NetScoopApi } from '../shared/api';
import type {
  AppSnapshot,
  Candidate,
  HistoryEntry,
  Job,
  JobSource,
  JobState,
  OperationResult,
  PendingSource,
  Settings,
  SettingsPatch,
} from '../core/types';
import { QUALITY_PRESET_LABELS } from '../core/types';
import { candidateSourceLabel, variantLabel } from '../core/candidates';
import { DEFAULT_SCOOP_HOTKEY, hotkeyDisplayLabel } from '../core/hotkey';
import { getMediaVisibility } from '../shared/media-visibility';

declare global {
  interface Window {
    netscoop: NetScoopApi;
  }
}

const api = window.netscoop;

type Tab = 'jobs' | 'history' | 'settings' | 'logs';

let snapshot: AppSnapshot | null = null;
let tab: Tab = 'jobs';
let lastSettingsJson = '';
let lastScoopAt = -1;
let toastTimer: number | undefined;

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing element #${id}`);
  return el as T;
};

function esc(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

function formatBytes(n: number | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  if (n < 1024) return `${Math.round(n)} B`;
  const kb = n / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function formatDuration(sec: number | undefined): string {
  if (sec == null || !Number.isFinite(sec)) return '';
  const total = Math.max(0, Math.round(sec));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

function formatTime(at: number | undefined, withDate = false): string {
  if (!at) return '';
  const d = new Date(at);
  const pad = (n: number): string => String(n).padStart(2, '0');
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return withDate ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time}` : time;
}

const STATE_LABELS: Record<JobState, string> = {
  queued: '排队中',
  analyzing: '分析中',
  needs_login: '可选登录',
  needs_playback: '需要播放',
  needs_choice: '选择候选',
  ready: '待下载',
  downloading: '下载中',
  merging: '合并中',
  verifying: '校验中',
  completed: '已完成',
  failed: '失败',
  canceled: '已取消',
};

function stateLabel(state: JobState): string {
  return STATE_LABELS[state] ?? state;
}

function toast(message: string, kind: 'info' | 'error' = 'info'): void {
  const el = $('toast');
  el.textContent = message;
  el.className = `toast${kind === 'error' ? ' err' : ''}`;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.add('hidden'), 4500);
}

function setIngestMsg(message: string, kind: '' | 'ok' | 'err' = ''): void {
  const el = $('ingest-msg');
  el.textContent = message;
  el.className = `inline-msg${kind ? ` ${kind}` : ''}`;
}

async function run(result: Promise<OperationResult>, silentOnOk = true): Promise<void> {
  try {
    const r = await result;
    if (r.message && (!r.ok || !silentOnOk)) toast(r.message, r.ok ? 'info' : 'error');
  } catch (err) {
    toast(`操作失败：${err instanceof Error ? err.message : String(err)}`, 'error');
  }
}

// ------------------------------------------------------------------ status bar

function renderStatus(s: AppSnapshot): void {
  $('version').textContent = `v${s.version}`;
  const pills: string[] = [];
  if (s.clipboardActive) {
    const mode = s.clipboardWatcher === 'clipwatch' ? '序列号监听' : '轮询回退';
    pills.push(`<span class="pill on" title="剪贴板监听：${mode}">剪贴板 ${mode} · ${s.settings.clipboardIntervalMs}ms</span>`);
  } else {
    pills.push(`<span class="pill" title="剪贴板监听默认关闭；在设置中同意并开启">剪贴板监听 关</span>`);
  }
  pills.push(`<span class="pill">画质 ${esc(QUALITY_PRESET_LABELS[s.settings.qualityPreset])}</span>`);
  pills.push(`<span class="pill">容器 ${s.settings.containerPreference === 'mp4' ? 'MP4 优先' : '不限'}</span>`);
  pills.push(`<span class="pill ${s.pendingCount > 0 ? 'on' : ''}" title="待扫货列表中的链接数">待扫货 ${s.pendingCount}</span>`);
  if (!s.scoopHotkey.enabled) {
    pills.push(`<span class="pill" title="在设置中启用并设置扫货快捷键">扫货快捷键 关</span>`);
  } else if (s.scoopHotkey.registered) {
    pills.push(`<span class="pill on" title="全局快捷键 ${esc(s.scoopHotkey.accelerator)}">扫货快捷键 ${esc(hotkeyDisplayLabel(s.scoopHotkey.accelerator))}</span>`);
  } else {
    pills.push(`<span class="pill warn" title="${esc(s.scoopHotkey.error ?? '快捷键未注册')}">扫货快捷键 未注册</span>`);
  }
  pills.push(`<span class="pill ${s.settings.autoDownload ? 'on' : ''}">自动下载 ${s.settings.autoDownload ? '开' : '关'}</span>`);
  const missing: string[] = [];
  if (!s.tools.ytdlp.ok) missing.push('yt-dlp');
  if (!s.tools.ffmpeg.ok) missing.push('ffmpeg');
  if (!s.tools.ffprobe.ok) missing.push('ffprobe');
  if (missing.length > 0) {
    pills.push(`<span class="pill warn" title="在“日志 / 诊断”中查看">工具不可用：${esc(missing.join('、'))}</span>`);
  } else {
    pills.push(`<span class="pill on" title="yt-dlp ${esc(s.tools.ytdlp.version)} · ffmpeg ${esc(s.tools.ffmpeg.version)}">引擎就绪</span>`);
  }
  if (s.queuedCount > 0) pills.push(`<span class="pill">排队 ${s.queuedCount}</span>`);
  $('status-bar').innerHTML = pills.join('');
}

// ------------------------------------------------------------------ pending list

const PENDING_SOURCE_LABELS: Record<PendingSource, string> = {
  clipboard: '剪贴板',
  manual: '手动',
  batch: '批量',
  scoop: '扫货',
};

function hotkeyStatusText(s: AppSnapshot): string {
  const hk = s.scoopHotkey;
  if (!hk.enabled) return '已禁用（在设置中勾选“启用全局扫货快捷键”并填写快捷键即可启用）';
  if (hk.registered) return `已注册：${hotkeyDisplayLabel(hk.accelerator)}（窗口聚焦/失焦/隐藏到托盘均可触发）`;
  return `未注册：${hk.error ?? '等待注册'}`;
}

function renderPending(s: AppSnapshot): void {
  $('pending-count').textContent = String(s.pendingCount);
  const hkEl = $('pending-hotkey');
  hkEl.textContent = s.scoopHotkey.enabled
    ? s.scoopHotkey.registered
      ? `快捷键：${hotkeyDisplayLabel(s.scoopHotkey.accelerator)}`
      : `快捷键未注册${s.scoopHotkey.error ? `：${s.scoopHotkey.error}` : ''}`
    : '快捷键已禁用';
  hkEl.className = `hint${s.scoopHotkey.enabled && !s.scoopHotkey.registered ? ' warn' : ''}`;
  const list = $('pending-list');
  if (s.pending.length === 0) {
    list.innerHTML =
      '<div class="muted">待扫货列表为空。开启剪贴板监听后复制的链接会先进入这里，也可以在上方输入框粘贴多个链接后点击“加入待扫货”。</div>';
    return;
  }
  const shown = s.pending.slice(0, 200);
  const rows = shown
    .map(
      (p) =>
        `<div class="pending-row"><span class="badge">${esc(PENDING_SOURCE_LABELS[p.source] ?? p.source)}</span><span class="pending-url" title="${esc(p.url)}">${esc(p.url)}</span><span class="muted mono">${esc(formatTime(p.addedAt, true))}</span><button class="btn small" data-action="pending-remove" data-id="${esc(p.id)}">移除</button></div>`,
    )
    .join('');
  const more = s.pending.length > shown.length ? `<div class="muted">仅显示前 ${shown.length} 条（共 ${s.pending.length} 条）；扫货仍按添加顺序提交最早加入的链接。</div>` : '';
  list.innerHTML = `${rows}${more}<div class="muted">扫货每次最多提交 ${Math.min(20, s.settings.maxBatchUrls)} 个（当前设置单批上限 ${s.settings.maxBatchUrls}），其余留待下次。</div>`;
}

// ------------------------------------------------------------------ jobs

function renderJobs(s: AppSnapshot): void {
  const panel = $('panel-jobs');
  if (s.jobs.length === 0) {
    panel.innerHTML = `<div class="empty"><strong>还没有任务</strong>复制一个媒体页面链接或粘贴到上方输入框，NetScoop 会自动分析并下载；也可以先加入待扫货列表再按快捷键批量扫货。默认只处理页面主视频，广告/推荐/无关音频会被过滤（可在设置中“显示全部媒体”）。遇到多个候选时在这里选择要保存的媒体；不强制登录。</div>`;
    return;
  }
  panel.innerHTML = s.jobs.map((j) => renderJob(j)).join('');
}

function renderJob(job: Job): string {
  const state = job.state;
  const id = esc(job.id);
  const sourceLabel: Record<JobSource, string> = { clipboard: '剪贴板', manual: '手动', batch: '批量', scoop: '扫货', e2e: '测试' };
  const title = job.title || job.candidates.find((c) => c.title)?.title || '';
  const parts: string[] = [];

  parts.push(`<article class="job state-${esc(state)}" data-job-id="${id}">`);
  parts.push(
    `<div class="job-head"><span class="badge ${esc(state)}">${esc(stateLabel(state))}</span><span class="badge">${esc(sourceLabel[job.source] ?? job.source)}</span><h3 class="job-title${title ? '' : ' untitled'}" title="${esc(title || job.url)}">${esc(title || '（未命名）')}</h3>${job.site ? `<span class="badge">${esc(job.site)}</span>` : ''}</div>`,
  );
  parts.push(`<div class="job-url" title="${esc(job.url)}">${esc(job.url)}</div>`);

  if (job.notice && state !== 'canceled') parts.push(`<div class="job-notice">${esc(job.notice)}</div>`);
  if (job.error) {
    parts.push(
      `<div class="job-error"><span class="err-code">${esc(job.error.code)}</span>${esc(job.error.message)}${job.error.hint ? `<div class="err-hint">下一步：${esc(job.error.hint)}</div>` : ''}</div>`,
    );
  }

  if (state === 'downloading' && job.progress) {
    const p = job.progress;
    const percent = p.percent ?? (p.totalBytes && p.totalBytes > 0 ? (p.receivedBytes / p.totalBytes) * 100 : undefined);
    const width = percent == null ? 0 : Math.max(0, Math.min(100, percent));
    const infoLeft = p.totalBytes ? `${formatBytes(p.receivedBytes)} / ${formatBytes(p.totalBytes)}${percent != null ? ` · ${percent.toFixed(1)}%` : ''}` : formatBytes(p.receivedBytes);
    const infoRight = p.speedBps != null ? `${formatBytes(p.speedBps)}/s${p.etaSec != null ? ` · 剩余 ${formatDuration(p.etaSec)}` : ''}` : '';
    parts.push(
      `<div class="progress-wrap"><div class="progress-info"><span>${esc(infoLeft)}</span><span>${esc(infoRight)}</span></div><div class="progress-bar"><div class="progress-fill${percent == null ? ' indeterminate' : ''}" style="width:${width.toFixed(1)}%"></div></div></div>`,
    );
  } else if (state === 'merging' || state === 'verifying') {
    const label = state === 'merging' ? 'ffmpeg 流复制重封装 / 合并（-c copy，不转码，CPU）' : 'ffprobe 校验输出文件';
    parts.push(
      `<div class="progress-wrap"><div class="progress-info"><span>${label}</span></div><div class="progress-bar"><div class="progress-fill indeterminate"></div></div></div>`,
    );
  } else if (state === 'analyzing') {
    parts.push(
      `<div class="progress-wrap"><div class="progress-info"><span>正在分析：直链/清单 → yt-dlp → 页面解析 → 内嵌浏览器兜底</span></div><div class="progress-bar"><div class="progress-fill indeterminate"></div></div></div>`,
    );
  }

  const showCandidates = job.candidates.length > 0 && ['needs_choice', 'ready', 'needs_login', 'needs_playback', 'failed'].includes(state);
  if (showCandidates) {
    const heading = job.needsChoiceReason || '候选媒体与格式（点击某个格式即可选择）';
    const visibility = getMediaVisibility(job.candidates, snapshot?.settings.showAllMedia === true);
    const { visible, filteredCount, showFilterRow, filterNote, toggleLabel, emptyMainNote } = visibility;
    parts.push(`<div class="candidates"><div class="candidates-title">${esc(heading)}</div>`);
    // The toggle row stays rendered while expanded (showAllMedia=true) so the user can always
    // return to the main-only view; the pure view-model is unit-tested in media-visibility.test.ts.
    if (showFilterRow) {
      const analysisNote =
        job.filteredCount != null && job.filteredCount > filteredCount ? `；本次分析共过滤 ${job.filteredCount} 个` : '';
      parts.push(
        `<div class="cand-filter-row"><span class="cand-note">${esc(`${filterNote}${analysisNote}`)}</span><button class="btn small" data-action="toggle-show-all">${esc(toggleLabel)}</button></div>`,
      );
    }
    if (emptyMainNote) {
      parts.push(`<div class="cand-note">${esc(emptyMainNote)}</div>`);
    }
    for (const c of visible) parts.push(renderCandidate(job, c));
    parts.push('</div>');
  }

  if (job.outputPath) parts.push(`<div class="job-output">${esc(job.outputPath)}</div>`);
  const meta: string[] = [];
  if (job.bytes != null) meta.push(formatBytes(job.bytes));
  if (job.durationSec) meta.push(formatDuration(job.durationSec));
  if (job.engine) meta.push(`引擎 ${job.engine}`);
  if (job.browserUsed) meta.push('内嵌浏览器兜底');
  if (meta.length > 0) parts.push(`<div class="job-meta">${esc(meta.join(' · '))}</div>`);

  const buttons: string[] = [];
  if (state === 'ready') buttons.push(`<button class="btn primary" data-action="job-start" data-job="${id}">开始下载</button>`);
  if (['queued', 'analyzing', 'downloading', 'merging', 'verifying', 'needs_choice', 'ready', 'needs_login', 'needs_playback'].includes(state)) {
    buttons.push(`<button class="btn" data-action="job-cancel" data-job="${id}">取消</button>`);
  }
  if (['failed', 'canceled', 'needs_login', 'needs_playback'].includes(state)) {
    buttons.push(`<button class="btn primary" data-action="job-retry" data-job="${id}">重试</button>`);
  }
  if (['needs_login', 'needs_playback', 'needs_choice', 'failed'].includes(state)) {
    buttons.push(`<button class="btn" data-action="job-login" data-job="${id}">应用内浏览器登录…</button>`);
  }
  if (state === 'completed' && job.outputPath) {
    buttons.push(`<button class="btn primary" data-action="job-open" data-path="${esc(job.outputPath)}">在文件夹中显示</button>`);
  }
  buttons.push(`<button class="btn ghost" data-action="job-external" data-job="${id}">系统浏览器打开</button>`);
  buttons.push(`<button class="btn ghost danger" data-action="job-remove" data-job="${id}">移除</button>`);
  parts.push(`<div class="job-actions">${buttons.join('')}</div>`);
  parts.push('</article>');
  return parts.join('');
}

function renderCandidate(job: Job, c: Candidate): string {
  const id = esc(job.id);
  const drm = c.drm || (c.variants.length > 0 && c.variants.every((v) => v.drm));
  const isPlaylist = c.kind === 'playlist' || !!c.playlist;
  const filtered = c.main === false && !isPlaylist;
  const parts: string[] = [];
  parts.push(`<div class="cand${drm ? ' drm' : ''}${filtered ? ' filtered' : ''}">`);
  parts.push(
    `<div class="cand-head"><span class="cand-source">${esc(candidateSourceLabel(c.source))}</span>${c.title ? `<span class="cand-meta">${esc(c.title)}</span>` : ''}<span class="cand-meta">置信度 ${Math.round((c.confidence ?? 0) * 100)}%</span><span class="cand-meta">引擎 ${esc(c.engine)}</span>${filtered ? '<span class="badge filtered">已过滤（非主媒体）</span>' : ''}${drm ? '<span class="badge drm">DRM 保护 · 已拒绝</span>' : ''}${isPlaylist ? '<span class="badge">播放列表 · 只读</span>' : ''}</div>`,
  );
  if (filtered) {
    const reasons = (c.filterReasons ?? []).length > 0 ? c.filterReasons!.join('、') : '非主媒体';
    const score = c.mainScore != null ? ` · 主媒体评分 ${c.mainScore.toFixed(2)}` : '';
    parts.push(
      `<div class="cand-note">主媒体过滤原因：${esc(reasons)}${esc(score)}。默认不自动下载；如确认需要，可手动选择下方格式。</div>`,
    );
  }
  if (drm) {
    const signals = c.drmSignals.length > 0 ? c.drmSignals.join(', ') : 'DRM 信号';
    parts.push(`<div class="cand-note">检测到 DRM（${esc(signals)}）：网兜不会绕过 DRM、付费墙、验证码或访问控制。</div>`);
  } else if (isPlaylist && c.playlist) {
    const pl = c.playlist;
    const rows = pl.entries
      .map(
        (e) =>
          `<div class="playlist-row"><span class="playlist-idx">${e.index}</span><span class="playlist-title" title="${esc(e.title ?? '')}">${esc(e.title || '（无标题）')}</span><span class="playlist-dur">${esc(formatDuration(e.durationSec))}</span></div>`,
      )
      .join('');
    const more = pl.truncated
      ? `仅展示前 ${pl.entries.length} 条${pl.total ? `（共 ${pl.total} 条）` : ''}；不整批展开。请复制单个条目的链接后单独粘贴。`
      : '播放列表只读展示，不整批展开；请复制单个条目的链接后单独粘贴。';
    parts.push(`<div class="playlist"><div class="playlist-head">${esc(more)}</div>${rows || '<div class="playlist-row muted">（空列表）</div>'}</div>`);
  } else if (!drm) {
    const variants = c.variants
      .filter((v) => !v.drm && !v.live && v.kind !== 'image' && v.kind !== 'playlist')
      .slice()
      .sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.tbrKbps ?? 0) - (a.tbrKbps ?? 0));
    if (variants.length === 0) {
      parts.push('<div class="cand-note">没有可下载的格式</div>');
    } else {
      parts.push('<div class="variants">');
      for (const v of variants) {
        parts.push(
          `<button class="variant-btn" data-action="choose" data-job="${id}" data-candidate="${esc(c.id)}" data-variant="${esc(v.id)}" title="选择该格式">${esc(variantLabel(v))}</button>`,
        );
      }
      parts.push('</div>');
    }
    if (c.note) parts.push(`<div class="cand-note">${esc(c.note)}</div>`);
  }
  parts.push('</div>');
  return parts.join('');
}

// ------------------------------------------------------------------ history

function renderHistory(s: AppSnapshot): void {
  const panel = $('panel-history');
  const entries = s.history.slice(0, 200);
  if (entries.length === 0) {
    panel.innerHTML = `<div class="empty"><strong>还没有历史记录</strong>完成或失败的任务会记录在这里（最多保留 ${s.settings.historyLimit} 条；超过 200 条时本页只显示最近的 200 条）。</div>`;
    return;
  }
  const rows = entries
    .map((h: HistoryEntry) => {
      const title = h.title || h.site || h.url;
      const actions: string[] = [];
      if (h.outputPath && h.state === 'completed') {
        actions.push(`<button class="btn small" data-action="history-open" data-path="${esc(h.outputPath)}">显示文件</button>`);
      }
      return `<tr>
        <td class="mono">${esc(formatTime(h.at, true))}</td>
        <td class="title-cell" title="${esc(h.url)}">${esc(title)}</td>
        <td><span class="badge ${esc(h.state)}">${esc(stateLabel(h.state))}</span></td>
        <td class="mono">${esc(h.quality ?? '')}</td>
        <td class="mono">${h.bytes != null ? esc(formatBytes(h.bytes)) : '—'}</td>
        <td class="mono">${esc(h.engine ?? '')}</td>
        <td class="err-cell">${esc(h.error ?? '')}</td>
        <td>${actions.join(' ')}</td>
      </tr>`;
    })
    .join('');
  panel.innerHTML = `<div class="section"><div class="inline-row" style="justify-content:space-between"><h2 style="margin:0">历史记录（${s.history.length}）</h2><button class="btn small danger" data-action="history-clear">清空历史</button></div></div>
    <table class="history"><thead><tr><th>时间</th><th>标题 / 链接</th><th>结果</th><th>画质</th><th>大小</th><th>引擎</th><th>错误</th><th></th></tr></thead><tbody>${rows}</tbody></table>`;
}

// ------------------------------------------------------------------ settings

function loginListHtml(s: AppSnapshot): string {
  if (s.loginSites.length === 0) return '<div class="muted">还没有保存任何站点的登录会话。</div>';
  return s.loginSites
    .map(
      (l) =>
        `<div class="login-row"><span class="site">${esc(l.site)}</span><span class="muted mono">${esc(l.lastLoginAt ? formatTime(l.lastLoginAt, true) : '')}</span><button class="btn small danger" data-action="settings-login-clear" data-site="${esc(l.site)}">清除该站点会话</button></div>`,
    )
    .join('');
}

function numField(key: keyof Settings, label: string, hint: string, min: number, max: number, step = 1): string {
  const value = snapshot!.settings[key] as number;
  return `<div class="field"><label for="set-${key}">${esc(label)}</label><input id="set-${key}" data-setting="${key}" type="number" min="${min}" max="${max}" step="${step}" value="${esc(value)}"><span class="field-hint">${esc(hint)}（${min}–${max}）</span></div>`;
}

function checkField(key: keyof Settings, label: string, hint: string): string {
  const checked = snapshot!.settings[key] as boolean;
  return `<label class="check-field" for="set-${key}"><input id="set-${key}" data-setting="${key}" type="checkbox" ${checked ? 'checked' : ''}><span class="check-text"><span>${esc(label)}</span><span class="check-hint">${esc(hint)}</span></span></label>`;
}

function renderSettings(s: AppSnapshot, force: boolean): void {
  if (!force && JSON.stringify(s.settings) === lastSettingsJson) return;
  lastSettingsJson = JSON.stringify(s.settings);
  const set = s.settings;
  const qualityOptions = (Object.keys(QUALITY_PRESET_LABELS) as Array<keyof typeof QUALITY_PRESET_LABELS>)
    .map((k) => `<option value="${k}"${set.qualityPreset === k ? ' selected' : ''}>${esc(QUALITY_PRESET_LABELS[k])}</option>`)
    .join('');
  const consentChecked = set.clipboardConsent;
  const panel = $('panel-settings');
  panel.innerHTML = `
    <section class="section">
      <h2>输出与命名</h2>
      <div class="section-desc">默认输出目录：%USERPROFILE%\\Downloads\\NetScoop。文件先下载到输出目录下的临时子目录，ffprobe 校验通过后再原子移动到最终位置。</div>
      <div class="form-grid">
        <div class="field wide"><label for="set-outputDir">输出目录</label>
          <div class="inline-row"><input id="set-outputDir" data-setting="outputDir" type="text" spellcheck="false" value="${esc(set.outputDir)}"><button class="btn" data-action="settings-pick-dir">选择目录…</button></div>
        </div>
        <div class="field wide"><label for="set-namingTemplate">命名模板</label><input id="set-namingTemplate" data-setting="namingTemplate" type="text" spellcheck="false" value="${esc(set.namingTemplate)}">
          <span class="field-hint">变量：{title} {resolution} {site} {id} {height} {date} {ext}；重名自动追加 -2、-3…</span>
        </div>
      </div>
    </section>

    <section class="section">
      <h2>画质与容器</h2>
      <div class="section-desc">默认策略为最高画质 MP4：存在可用 MP4 变体时只在 MP4 中选择最高画质（分辨率 → 编码 → 码率），不会因为存在更高分辨率的 WebM/MKV 等非 MP4 而改选非 MP4；没有任何 MP4 时回退到最佳可用格式并在任务中提示。不转码，仅 CPU 流复制（-c copy）重封装/合并。</div>
      <div class="form-grid">
        <div class="field"><label for="set-qualityPreset">画质策略</label><select id="set-qualityPreset" data-setting="qualityPreset">${qualityOptions}</select>
          <span class="field-hint">仅影响自动选择与可选格式限制；多候选时仍可手动选择。</span>
        </div>
        <div class="field"><label for="set-containerPreference">容器偏好</label><select id="set-containerPreference" data-setting="containerPreference">
          <option value="mp4"${set.containerPreference === 'mp4' ? ' selected' : ''}>MP4 优先（默认：存在 MP4 时只用 MP4）</option>
          <option value="any"${set.containerPreference === 'any' ? ' selected' : ''}>不限容器（最高画质优先，旧行为）</option>
        </select>
          <span class="field-hint">仅影响自动选择；手动选择格式不受容器偏好限制。</span>
        </div>
      </div>
    </section>

    <section class="section">
      <h2>待扫货与快捷键</h2>
      <div class="section-desc">开启剪贴板监听后，捕获的链接默认先进入待扫货列表，不再立即分析/下载；按全局快捷键或“立即扫货”一次提交最多 20 个 URL（批量解析 → 主视频过滤 → 自动下载），提交后清空已消费项、超出部分留待下次。扫货是显式提交：即使关闭“自动下载”，命中唯一主视频后也会自动选择并开始下载。</div>
      <div class="form-grid">
        ${checkField('pendingListEnabled', '剪贴板链接先进入待扫货列表', '关闭后恢复旧行为：剪贴板捕获的链接立即加入任务并分析')}
        ${checkField('scoopHotkeyEnabled', '启用全局扫货快捷键', '窗口聚焦、失焦或隐藏到托盘时均可触发；空列表/每次扫货都有可见反馈')}
        <div class="field"><label for="set-scoopHotkey">扫货快捷键</label><input id="set-scoopHotkey" data-setting="scoopHotkey" type="text" spellcheck="false" placeholder="${esc(DEFAULT_SCOOP_HOTKEY)}" value="${esc(set.scoopHotkey)}" autocapitalize="off">
          <span class="field-hint">默认 ${esc(DEFAULT_SCOOP_HOTKEY)}（避开 XDownload 默认的 Ctrl+Alt+D）；示例：CommandOrControl+Alt+S、F9。留空或取消勾选即禁用。</span>
        </div>
        ${checkField('showAllMedia', '显示全部媒体（含被过滤项）', '在任务中展开被主媒体过滤的广告/推荐/无关音频候选并允许手动选择；默认只显示主媒体')}
        <div class="field wide"><label>快捷键状态</label><span id="hotkey-status" class="field-hint${s.scoopHotkey.enabled && !s.scoopHotkey.registered ? ' warn' : ''}">${esc(hotkeyStatusText(s))}</span></div>
      </div>
    </section>

    <section class="section">
      <h2>剪贴板与批量</h2>
      <div class="section-desc">默认关闭监听；首次开启必须同意。只处理包含 http(s) 链接且不超过 100KB 的文本；相同链接再次复制会通过剪贴板序列号重新触发。批量 URL 不弹确认框，单批最多 20 个链接（超出自动截断并提示；待扫货列表本身最多保留 500 项，扫货每次最多消费 20 项）。</div>
      <div class="form-grid">
        ${checkField('clipboardConsent', '同意监听剪贴板', '仅本机读取剪贴板文本；不读取系统浏览器 Cookie，不上传任何数据')}
        <label class="check-field" for="set-clipboardEnabled"><input id="set-clipboardEnabled" data-setting="clipboardEnabled" type="checkbox" ${set.clipboardEnabled ? 'checked' : ''} ${consentChecked ? '' : 'disabled'}><span class="check-text"><span>开启剪贴板监听</span><span class="check-hint">开启时记录当前剪贴板为基线，不会处理开启前的内容</span></span></label>
        ${numField('clipboardIntervalMs', '轮询间隔（毫秒）', '默认 100', 50, 2000)}
        ${numField('clipboardDebounceMs', '防抖（毫秒）', '默认 250', 50, 1000)}
        ${checkField('autoDownload', '自动下载', '关闭后：分析命中后停在“待下载”，需手动点击“开始下载”')}
        ${numField('duplicateWindowMinutes', '重复提示窗口（分钟）', '窗口内重复链接会附提醒但不会弹确认框', 1, 60)}
        ${numField('maxBatchUrls', '单批最大链接数', '单批安全上限，超出自动截断并提示', 1, 20)}
      </div>
    </section>

    <section class="section">
      <h2>并发、限速与清理</h2>
      <div class="form-grid">
        ${numField('analysisConcurrency', '分析并发', '默认 2', 1, 3)}
        ${numField('downloadConcurrency', '下载任务并发', '默认 2', 1, 4)}
        ${numField('perHostConcurrency', '同一主机并发', '默认 2', 1, 4)}
        ${numField('segmentConcurrency', '分片/分段并发', '默认 4', 1, 6)}
        ${numField('mergeConcurrency', 'ffmpeg 合并并发', '设计锁定为 1（CPU 流复制）', 1, 1)}
        ${numField('rateLimitKBps', '全局限速 KB/s', '0 表示不限速', 0, 10000000)}
        ${numField('historyLimit', '历史保留条数', '默认 800', 500, 1000)}
        ${numField('tempTtlHours', '临时文件保留（小时）', '默认 72；启动时与每小时清理过期临时目录', 1, 720)}
      </div>
    </section>

    <section class="section">
      <h2>浏览器兜底与通知</h2>
      <div class="grid form-grid">
        ${checkField('embedBrowserFallback', '启用内嵌 Chromium 兜底（L3）', '前几层无结果时启动隐藏窗口抓包；需要登录/验证码/播放时才显示')}
        ${checkField('ytdlpUpdateCheck', '每日检查 yt-dlp 更新', '官方 SHA256 校验、原子替换、保留旧版可回滚；ffmpeg/ffprobe 锁定不更新')}
        ${checkField('notifyOnComplete', '完成时通知', '点击通知可打开文件所在目录')}
        ${checkField('notifyOnFailure', '失败时通知', '点击通知回到任务列表；剪贴板触发的“无媒体”保持静默')}
        ${checkField('keepFailedTemp', '失败时保留临时文件', '便于重试续传；关闭后失败即删除临时目录')}
      </div>
    </section>

    <section class="section">
      <h2>应用内登录（可选）</h2>
      <div class="section-desc">不强制登录：公开内容不登录也能完成全流程与选择候选。登录只在 NetScoop 自己的持久化 Chromium 分区中按站点保存，不会读取或导入系统浏览器的 Cookie，也不会把 Cookie 发给其它站点。</div>
      <div id="login-list" class="login-list">${loginListHtml(s)}</div>
      <div class="inline-row"><input id="login-url" type="text" spellcheck="false" placeholder="https://站点示例/（打开应用内浏览器并登录）"><button class="btn" data-action="settings-login-open">打开应用内登录</button></div>
    </section>

    <div class="settings-actions">
      <button class="btn primary" data-action="settings-save">保存设置</button>
      <span id="settings-msg" class="settings-msg">修改后点击保存；设置重启后保持。</span>
    </div>`;
}

async function saveSettings(): Promise<void> {
  const patch: Record<string, unknown> = {};
  document.querySelectorAll<HTMLInputElement | HTMLSelectElement>('#panel-settings [data-setting]').forEach((el) => {
    const key = el.dataset.setting;
    if (!key) return;
    if (el instanceof HTMLInputElement && el.type === 'checkbox') patch[key] = el.checked;
    else if (el instanceof HTMLInputElement && el.type === 'number') patch[key] = Number(el.value);
    else patch[key] = el.value;
  });
  if (patch.clipboardConsent === true) {
    // Keep the current explicit enable choice; the checkbox itself is the intent.
  }
  try {
    const r = await api.updateSettings(patch as SettingsPatch);
    const msg = $('settings-msg');
    msg.textContent = r.message;
    msg.className = `settings-msg ${r.ok ? 'ok' : 'err'}`;
    const s = await api.getSnapshot();
    snapshot = s;
    onSnapshot(s);
  } catch (err) {
    toast(`保存失败：${err instanceof Error ? err.message : String(err)}`, 'error');
  }
}

// ------------------------------------------------------------------ logs / diagnostics

function renderLogs(s: AppSnapshot): void {
  const t = s.tools;
  const toolCard = (name: string, ok: boolean, ver: string): string =>
    `<div class="tool${ok ? '' : ' bad'}"><span class="tool-name">${esc(name)}</span><span class="tool-ver">${ok ? esc(ver) : '不可用（检查 %LOCALAPPDATA%\\NetScoop\\bin）'}</span></div>`;
  const logs = s.logs
    .slice()
    .reverse()
    .map(
      (l) =>
        `<div class="log-line log-${esc(l.level)}"><span class="log-time">${esc(formatTime(l.at))}</span><span class="log-level">${esc(l.level.toUpperCase())}</span><span class="log-msg">${esc(l.message)}</span></div>`,
    )
    .join('');
  $('panel-logs').innerHTML = `
    <section class="section">
      <h2>内置工具</h2>
      <div class="section-desc">安装包内嵌固定版本的 yt-dlp、ffmpeg（LGPL）、ffprobe；首次启动释放到 %LOCALAPPDATA%\\NetScoop\\bin。ffmpeg/ffprobe 锁定不更新；yt-dlp 可更新（SHA256 校验、原子替换、保留旧版可回滚）。</div>
      <div class="tool-grid">
        ${toolCard('yt-dlp', t.ytdlp.ok, t.ytdlp.version)}
        ${toolCard('ffmpeg（LGPL，仅 CPU 流复制）', t.ffmpeg.ok, t.ffmpeg.version)}
        ${toolCard('ffprobe', t.ffprobe.ok, t.ffprobe.ok ? '就绪' : '')}
        ${toolCard('ClipWatch（剪贴板序列号监听）', t.clipwatch.ok, t.clipwatch.ok ? '就绪' : '')}
      </div>
      <div class="tool-actions">
        <button class="btn" data-action="tools-update">检查 yt-dlp 更新</button>
        <button class="btn" data-action="tools-cleanup">立即清理过期临时文件</button>
        <button class="btn ghost" data-action="open-output">打开下载目录</button>
        <button class="btn ghost" data-action="open-data">打开数据目录</button>
        <button class="btn ghost" data-action="open-bin">打开工具目录</button>
      </div>
      <div class="job-meta">数据目录：${esc(s.dataDir)} · 工具目录：${esc(s.binDir)} · 运行模式：${s.isPackaged ? '打包版' : '开发版'}</div>
    </section>
    <section class="section">
      <h2>日志（已脱敏）</h2>
      <div class="section-desc">Cookie、token、签名 URL 的查询参数会在写入前脱敏；最多保留最近 300 条内存日志。</div>
      <div class="logs">${logs || '<div class="muted">暂无日志</div>'}</div>
    </section>`;
}

// ------------------------------------------------------------------ tabs / snapshot

function switchTab(next: Tab): void {
  tab = next;
  document.querySelectorAll<HTMLElement>('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === next));
  (['jobs', 'history', 'settings', 'logs'] as const).forEach((t) => $('panel-' + t).classList.toggle('hidden', t !== next));
  if (!snapshot) return;
  if (next === 'settings') renderSettings(snapshot, true);
  else if (next === 'history') renderHistory(snapshot);
  else if (next === 'logs') renderLogs(snapshot);
  else renderJobs(snapshot);
}

function onSnapshot(s: AppSnapshot): void {
  snapshot = s;
  renderStatus(s);
  renderPending(s);
  if (s.lastScoop && s.lastScoop.at !== lastScoopAt) {
    lastScoopAt = s.lastScoop.at;
    if (s.lastScoop.message) toast(s.lastScoop.message, s.lastScoop.ok ? 'info' : 'error');
  }
  const activeCount = s.jobs.filter((j) => !['completed', 'failed', 'canceled'].includes(j.state)).length;
  $('tab-jobs-count').textContent = activeCount > 0 ? String(activeCount) : '';
  $('tab-history-count').textContent = s.history.length > 0 ? String(s.history.length) : '';
  if (tab === 'jobs') renderJobs(s);
  else if (tab === 'history') renderHistory(s);
  else if (tab === 'logs') renderLogs(s);
  else if (tab === 'settings') {
    renderSettings(s, false);
    const hkStatus = document.getElementById('hotkey-status');
    if (hkStatus) {
      hkStatus.textContent = hotkeyStatusText(s);
      hkStatus.className = `field-hint${s.scoopHotkey.enabled && !s.scoopHotkey.registered ? ' warn' : ''}`;
    }
    const list = document.getElementById('login-list');
    if (list) list.innerHTML = loginListHtml(s);
  }
}

// ------------------------------------------------------------------ actions

async function doIngest(): Promise<void> {
  const ta = $<HTMLTextAreaElement>('url-input');
  const text = ta.value;
  if (!text.trim()) {
    setIngestMsg('请先粘贴链接或包含链接的文本', 'err');
    return;
  }
  const count = (text.match(/https?:\/\//gi) ?? []).length;
  const source: JobSource = count > 1 ? 'batch' : 'manual';
  try {
    const res = await api.ingest({ text, source });
    const parts = [res.message];
    if (res.rejected.length > 0) parts.push(`被忽略：${res.rejected.map((r) => `${r.url}（${r.reason}）`).join('；')}`);
    setIngestMsg(parts.join(' · '), res.ok ? (res.rejected.length > 0 ? '' : 'ok') : 'err');
    if (res.ok) ta.value = '';
  } catch (err) {
    setIngestMsg(`添加失败：${err instanceof Error ? err.message : String(err)}`, 'err');
  }
}

async function doPendingAdd(): Promise<void> {
  const ta = $<HTMLTextAreaElement>('url-input');
  const text = ta.value;
  if (!text.trim()) {
    setIngestMsg('请先粘贴链接或包含链接的文本', 'err');
    return;
  }
  const count = (text.match(/https?:\/\//gi) ?? []).length;
  const source: PendingSource = count > 1 ? 'batch' : 'manual';
  try {
    const res = await api.addPending({ text, source });
    const parts = [res.message];
    if (res.rejected.length > 0) parts.push(`被忽略：${res.rejected.map((r) => `${r.url}（${r.reason}）`).join('；')}`);
    setIngestMsg(parts.join(' · '), res.ok ? (res.rejected.length > 0 ? '' : 'ok') : 'err');
    if (res.ok) ta.value = '';
  } catch (err) {
    setIngestMsg(`加入待扫货失败：${err instanceof Error ? err.message : String(err)}`, 'err');
  }
}

async function doPasteIngest(): Promise<void> {
  try {
    const text = await api.getClipboardText();
    if (!text || !text.trim()) {
      setIngestMsg('剪贴板里没有文本', 'err');
      return;
    }
    const count = (text.match(/https?:\/\//gi) ?? []).length;
    if (snapshot?.settings.pendingListEnabled !== false) {
      const res = await api.addPending({ text, source: count > 1 ? 'batch' : 'manual' });
      const parts = [res.message];
      if (res.rejected.length > 0) parts.push(`被忽略：${res.rejected.map((r) => `${r.url}（${r.reason}）`).join('；')}`);
      setIngestMsg(parts.join(' · '), res.ok ? (res.rejected.length > 0 ? '' : 'ok') : 'err');
      return;
    }
    const source: JobSource = count > 1 ? 'batch' : 'manual';
    const res = await api.ingest({ text, source });
    const parts = [res.message];
    if (res.rejected.length > 0) parts.push(`被忽略：${res.rejected.map((r) => `${r.url}（${r.reason}）`).join('；')}`);
    setIngestMsg(parts.join(' · '), res.ok ? '' : 'err');
  } catch (err) {
    setIngestMsg(`读取剪贴板失败：${err instanceof Error ? err.message : String(err)}`, 'err');
  }
}

async function doScoop(): Promise<void> {
  try {
    const res = await api.scoopPending();
    setIngestMsg(res.message, res.ok ? 'ok' : 'err');
    toast(res.message, res.ok ? 'info' : 'error');
  } catch (err) {
    const message = `扫货失败：${err instanceof Error ? err.message : String(err)}`;
    setIngestMsg(message, 'err');
    toast(message, 'error');
  }
}

function findJob(jobId: string | undefined): Job | undefined {
  return snapshot?.jobs.find((j) => j.id === jobId);
}

async function handleAction(action: string, el: HTMLElement): Promise<void> {
  const jobId = el.dataset.job;
  switch (action) {
    case 'tab':
      switchTab(el.dataset.tab as Tab);
      return;
    case 'ingest':
      await doIngest();
      return;
    case 'pending-add':
      await doPendingAdd();
      return;
    case 'paste-ingest':
      await doPasteIngest();
      return;
    case 'pending-scoop':
      await doScoop();
      return;
    case 'pending-clear':
      if ((snapshot?.pendingCount ?? 1) === 0) {
        toast('待扫货列表已经为空', 'info');
        return;
      }
      if (window.confirm(`确定清空待扫货列表吗？（${snapshot?.pendingCount ?? 0} 个链接）`)) await run(api.clearPending(), false);
      return;
    case 'pending-remove':
      await run(api.removePending(el.dataset.id ?? ''), false);
      return;
    case 'toggle-show-all': {
      const next = !(snapshot?.settings.showAllMedia === true);
      await run(api.updateSettings({ showAllMedia: next }), true);
      if (snapshot) onSnapshot(snapshot);
      toast(next ? '已显示全部媒体（含被过滤的广告/推荐/无关音频候选）' : '已收起被过滤的非主媒体', 'info');
      return;
    }
    case 'job-cancel':
      await run(api.cancelJob(jobId ?? ''));
      return;
    case 'job-retry':
      await run(api.retryJob(jobId ?? ''));
      return;
    case 'job-remove':
      await run(api.removeJob(jobId ?? ''));
      return;
    case 'job-start':
      await run(api.startJob(jobId ?? ''));
      return;
    case 'job-open':
      await run(api.showItemInFolder(el.dataset.path ?? ''));
      return;
    case 'job-login': {
      const job = findJob(jobId);
      if (!job) return;
      await run(api.openLogin({ url: job.url, jobId: job.id }), false);
      return;
    }
    case 'job-external': {
      const job = findJob(jobId);
      if (!job) return;
      await run(api.openExternal(job.url), false);
      return;
    }
    case 'choose':
      await run(api.choose({ jobId: jobId ?? '', candidateId: el.dataset.candidate ?? '', variantId: el.dataset.variant ?? '' }), false);
      return;
    case 'history-clear':
      if (window.confirm('确定清空全部历史记录吗？（不影响已下载的文件）')) await run(api.clearHistory(), false);
      return;
    case 'history-open':
      await run(api.showItemInFolder(el.dataset.path ?? ''));
      return;
    case 'settings-save':
      await saveSettings();
      return;
    case 'settings-pick-dir': {
      const res = await api.chooseOutputDir();
      if (res.ok && res.path) {
        const input = document.getElementById('set-outputDir') as HTMLInputElement | null;
        if (input) input.value = res.path;
      } else if (res.message && res.message !== '已取消') {
        toast(res.message, 'error');
      }
      return;
    }
    case 'settings-login-open': {
      const input = document.getElementById('login-url') as HTMLInputElement | null;
      const url = input?.value.trim() ?? '';
      if (!/^https?:\/\//i.test(url)) {
        toast('请输入 http(s) 开头的站点地址', 'error');
        return;
      }
      await run(api.openLogin({ url }), false);
      return;
    }
    case 'settings-login-clear':
      await run(api.clearLogin(el.dataset.site ?? ''), false);
      return;
    case 'tools-update':
      await run(api.checkYtdlpUpdate(true), false);
      return;
    case 'tools-cleanup':
      await run(api.cleanup(), false);
      return;
    case 'open-output':
      await run(api.openOutputDir(), false);
      return;
    case 'open-data':
      await run(api.openDataDir(), false);
      return;
    case 'open-bin':
      await run(api.openBinDir(), false);
      return;
    default:
      return;
  }
}

document.addEventListener('click', (e) => {
  const target = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-action]');
  if (!target) return;
  void handleAction(target.dataset.action ?? '', target);
});

document.addEventListener('change', (e) => {
  const el = e.target as HTMLInputElement | null;
  if (el?.id === 'set-clipboardConsent') {
    const enabled = document.getElementById('set-clipboardEnabled') as HTMLInputElement | null;
    if (enabled) {
      enabled.disabled = !el.checked;
      if (!el.checked) enabled.checked = false;
    }
  }
});

$<HTMLTextAreaElement>('url-input').addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    void doIngest();
  }
});

api.onSnapshot(onSnapshot);
void api
  .getSnapshot()
  .then((s) => onSnapshot(s))
  .catch((err: unknown) => toast(`读取状态失败：${err instanceof Error ? err.message : String(err)}`, 'error'));
