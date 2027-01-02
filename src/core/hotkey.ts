// Global "scoop" (扫货) hotkey helpers. Pure functions so validation/conflict rules are
// covered by unit tests without Electron. The actual registration lives in the main process.

/** Default avoids XDownload's Ctrl+Alt+D so both apps can run side by side. */
export const DEFAULT_SCOOP_HOTKEY = 'CommandOrControl+Alt+S';
export const XDOWNLOAD_HOTKEY = 'Control+Alt+D';

const MODIFIER_ALIASES: Record<string, string> = {
  commandorcontrol: 'CommandOrControl',
  commandorctrl: 'CommandOrControl',
  cmdorctrl: 'CommandOrControl',
  command: 'Command',
  cmd: 'Command',
  control: 'Control',
  ctrl: 'Control',
  alt: 'Alt',
  option: 'Alt',
  altgr: 'AltGr',
  shift: 'Shift',
  super: 'Super',
  meta: 'Super',
};

const MODIFIER_NAMES = new Set(['CommandOrControl', 'Command', 'Control', 'Alt', 'AltGr', 'Shift', 'Super']);

const KEY_RE = /^(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Space|Tab|Enter|Return|Esc(?:ape)?|Backspace|Delete|Insert|Home|End|PageUp|PageDown|Up|Down|Left|Right|Plus|numdec|num[0-9]|numpad[0-9]|media[0-9A-Za-z]+|VolumeUp|VolumeDown|VolumeMute|PrintScreen|Scrolllock|Capslock)$/i;

const KEY_ALIASES: Record<string, string> = {
  return: 'Enter',
  esc: 'Escape',
  plus: 'Plus',
  space: 'Space',
  tab: 'Tab',
  enter: 'Enter',
  backspace: 'Backspace',
  delete: 'Delete',
  insert: 'Insert',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  volumeup: 'VolumeUp',
  volumedown: 'VolumeDown',
  volumemute: 'VolumeMute',
  printscreen: 'PrintScreen',
  scrolllock: 'Scrolllock',
  capslock: 'Capslock',
  numdec: 'numdec',
};

/**
 * Normalise a user-entered accelerator into Electron's `globalShortcut` syntax.
 * Returns undefined for invalid input (no key, multiple keys, no modifier, duplicates).
 * A bare function key (F1–F24) is accepted without a modifier; all other keys require one.
 */
export function normalizeScoopHotkey(raw: string | undefined | null): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const tokens = raw
    .split('+')
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  if (tokens.length < 1 || tokens.length > 5) return undefined;
  const modifiers: string[] = [];
  let key: string | undefined;
  for (const token of tokens) {
    const lower = token.toLowerCase();
    const modifier = MODIFIER_ALIASES[lower];
    if (modifier) {
      if (modifiers.includes(modifier)) return undefined;
      modifiers.push(modifier);
      continue;
    }
    if (key !== undefined) return undefined; // two non-modifier keys
    if (!KEY_RE.test(token)) return undefined;
    const alias = KEY_ALIASES[lower];
    const upper = token.toUpperCase();
    key = alias ?? (/^[a-z0-9]$/i.test(token) ? upper : token.length <= 2 ? upper : token[0].toUpperCase() + token.slice(1));
  }
  if (key === undefined) return undefined;
  if (modifiers.length === 0 && !/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(key)) return undefined;
  if (modifiers.length > 0 && !MODIFIER_NAMES.has(modifiers[0])) return undefined;
  return [...modifiers, key].join('+');
}

function canonicalParts(accelerator: string): string[] {
  return accelerator
    .toLowerCase()
    .split('+')
    .map((t) => t.trim())
    .map((t) => {
      if (t === 'ctrl' || t === 'control') return 'control';
      if (t === 'cmdorctrl' || t === 'commandorcontrol' || t === 'commandorctrl') return 'commandorcontrol';
      if (t === 'cmd' || t === 'command') return 'command';
      if (t === 'option') return 'alt';
      return t;
    })
    .sort();
}

/** True when the accelerator is the Ctrl+Alt+D combination XDownload uses by default. */
export function isXDownloadHotkey(accelerator: string | undefined): boolean {
  if (!accelerator) return false;
  const parts = canonicalParts(accelerator);
  return parts.length === 3 && parts.includes('control') && parts.includes('alt') && parts.includes('d');
}

/** Human hint shown next to the setting (or logged) when the user picks XDownload's hotkey. */
export function hotkeyConflictHint(accelerator: string | undefined): string | undefined {
  if (!isXDownloadHotkey(accelerator)) return undefined;
  return 'Ctrl+Alt+D 是 XDownload 默认使用的快捷键，若 XDownload 正在运行可能注册失败；建议改用 CommandOrControl+Alt+S。';
}

/** Compact display label for the UI (CommandOrControl → Ctrl/Cmd). */
export function hotkeyDisplayLabel(accelerator: string): string {
  if (!accelerator) return '未设置';
  return accelerator.replace(/CommandOrControl|CmdOrCtrl/gi, 'Ctrl/Cmd').replace(/Control/gi, 'Ctrl');
}
