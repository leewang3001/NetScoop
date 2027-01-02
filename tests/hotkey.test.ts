import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SCOOP_HOTKEY,
  XDOWNLOAD_HOTKEY,
  hotkeyConflictHint,
  hotkeyDisplayLabel,
  isXDownloadHotkey,
  normalizeScoopHotkey,
} from '../src/core/hotkey';

describe('global scoop hotkey helpers', () => {
  it('defaults to CommandOrControl+Alt+S and avoids XDownload Ctrl+Alt+D', () => {
    expect(DEFAULT_SCOOP_HOTKEY).toBe('CommandOrControl+Alt+S');
    expect(XDOWNLOAD_HOTKEY).toBe('Control+Alt+D');
    expect(isXDownloadHotkey(DEFAULT_SCOOP_HOTKEY)).toBe(false);
    expect(hotkeyConflictHint(DEFAULT_SCOOP_HOTKEY)).toBeUndefined();
    expect(normalizeScoopHotkey(DEFAULT_SCOOP_HOTKEY)).toBe(DEFAULT_SCOOP_HOTKEY);
  });

  it('normalises modifier/key aliases and case', () => {
    expect(normalizeScoopHotkey('ctrl+alt+s')).toBe('Control+Alt+S');
    expect(normalizeScoopHotkey('CommandOrControl + Alt + s')).toBe('CommandOrControl+Alt+S');
    expect(normalizeScoopHotkey('cmdorctrl+shift+K')).toBe('CommandOrControl+Shift+K');
    expect(normalizeScoopHotkey('option+return')).toBe('Alt+Enter');
    expect(normalizeScoopHotkey('F9')).toBe('F9');
    expect(normalizeScoopHotkey('f24')).toBe('F24');
    expect(normalizeScoopHotkey('mediaplaypause')).toBeUndefined();
    expect(normalizeScoopHotkey('Alt+MediaPlayPause')).toBe('Alt+MediaPlayPause');
  });

  it('rejects invalid combinations so the setting can fall back / disable', () => {
    expect(normalizeScoopHotkey('')).toBeUndefined();
    expect(normalizeScoopHotkey('   ')).toBeUndefined();
    expect(normalizeScoopHotkey('S')).toBeUndefined(); // non-function key needs a modifier
    expect(normalizeScoopHotkey('Ctrl+Alt')).toBeUndefined(); // no key
    expect(normalizeScoopHotkey('Ctrl+Alt+S+D')).toBeUndefined(); // two keys
    expect(normalizeScoopHotkey('Ctrl+Ctrl+S')).toBeUndefined(); // duplicate modifier
    expect(normalizeScoopHotkey('Ctrl+NotAKey')).toBeUndefined();
    expect(normalizeScoopHotkey('F25')).toBeUndefined();
    expect(normalizeScoopHotkey(undefined)).toBeUndefined();
  });

  it('flags the XDownload default combination as a conflict (any modifier order/case)', () => {
    expect(isXDownloadHotkey('Control+Alt+D')).toBe(true);
    expect(isXDownloadHotkey('alt+ctrl+d')).toBe(true);
    expect(isXDownloadHotkey('CommandOrControl+Alt+D')).toBe(false);
    expect(isXDownloadHotkey('Ctrl+Shift+D')).toBe(false);
    expect(hotkeyConflictHint('Control+Alt+D')).toContain('XDownload');
    expect(hotkeyConflictHint('CommandOrControl+Alt+S')).toBeUndefined();
  });

  it('renders a compact display label', () => {
    expect(hotkeyDisplayLabel('CommandOrControl+Alt+S')).toBe('Ctrl/Cmd+Alt+S');
    expect(hotkeyDisplayLabel('Control+Shift+K')).toBe('Ctrl+Shift+K');
    expect(hotkeyDisplayLabel('')).toBe('未设置');
  });
});
