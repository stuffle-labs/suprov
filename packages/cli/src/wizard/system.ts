import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** Side effects the wizard needs from the OS, injectable for tests. */
export interface WizardSystem {
  /** Opens a URL in the default browser. Only ever called with a catalogue URL (see `safeCatalogueUrl`). */
  openUrl(url: string): Promise<boolean>;
  /** Empties the system clipboard where a tool for it exists; false when it cannot. */
  clearClipboard(): Promise<boolean>;
  readFile(path: string, maxBytes: number): string;
}

/** A guide link the wizard may open: https only, and exactly one of the catalogue's own URLs for that provider. */
export function safeCatalogueUrl(url: string | undefined, catalogue: Array<string | undefined>): string | undefined {
  if (!url || !catalogue.includes(url)) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.username && !u.password ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

const run = (cmd: string, args: string[], stdin?: string) =>
  new Promise<boolean>((resolve) => {
    // execFile/spawn with an argument array: no shell, so the URL cannot be interpreted as a command.
    const child = spawn(cmd, args, { stdio: [stdin === undefined ? 'ignore' : 'pipe', 'ignore', 'ignore'], detached: false });
    child.on('error', () => resolve(false));
    child.on('exit', (code) => resolve(code === 0));
    if (stdin !== undefined) child.stdin!.end(stdin);
  });

const has = (cmd: string) => new Promise<boolean>((resolve) => execFile(process.platform === 'win32' ? 'where' : 'which', [cmd], (err) => resolve(!err)));

export function nodeSystem(platform = process.platform, env = process.env): WizardSystem {
  return {
    async openUrl(url) {
      if (platform === 'darwin') return run('open', [url]);
      // `start` treats the first quoted argument as a window title, hence the empty "".
      if (platform === 'win32') return run('cmd', ['/c', 'start', '""', url.replace(/&/g, '^&')]);
      return (await has('xdg-open')) ? run('xdg-open', [url]) : false;
    },
    async clearClipboard() {
      if (platform === 'darwin') return run('pbcopy', [], '');
      if (platform === 'win32') return run('cmd', ['/c', 'type nul | clip']);
      if (env.WAYLAND_DISPLAY && (await has('wl-copy'))) return run('wl-copy', ['--clear']);
      if (await has('xclip')) return run('xclip', ['-selection', 'clipboard', '-i'], '');
      if (await has('xsel')) return run('xsel', ['--clipboard', '--clear']);
      return false;
    },
    readFile(path, maxBytes) {
      const st = statSync(path);
      if (!st.isFile()) throw new Error('not a regular file');
      if (st.size > maxBytes) throw new Error(`larger than ${maxBytes} bytes`);
      return readFileSync(path, 'utf8');
    },
  };
}

/** Wizard progress: provider ids only (never a secret), so a run can be resumed. */
export interface WizardProgress {
  goals: string[];
  done: string[];
  skipped: string[];
  updatedAt: number;
}

export class ProgressFile {
  constructor(readonly path: string) {}

  load(): WizardProgress | undefined {
    if (!existsSync(this.path)) return undefined;
    try {
      const d = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<WizardProgress>;
      const ids = (x: unknown) => (Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(s)) : []);
      return { goals: ids(d.goals), done: ids(d.done), skipped: ids(d.skipped), updatedAt: Number(d.updatedAt) || 0 };
    } catch {
      return undefined;
    }
  }

  save(p: WizardProgress): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify({ goals: p.goals, done: p.done, skipped: p.skipped, updatedAt: p.updatedAt }, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}
