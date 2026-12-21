import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';

const run = promisify(execFile);
const SERVICE = 'suprov';
const ACCOUNT = 'master-key';

export interface MasterKeySource {
  readonly name: string;
  get(): Promise<Buffer>;
}

async function tryRun(cmd: string, args: string[], input?: string): Promise<string | undefined> {
  try {
    if (input !== undefined) {
      return await new Promise((resolve, reject) => {
        const p = execFile(cmd, args, { timeout: 5000 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
        p.stdin?.end(input);
      });
    }
    const { stdout } = await run(cmd, args, { timeout: 5000 });
    return stdout;
  } catch {
    return undefined;
  }
}

/** macOS Keychain via the `security` CLI. */
class MacKeychain implements MasterKeySource {
  readonly name = 'macos-keychain';
  async get(): Promise<Buffer> {
    const existing = await tryRun('security', ['find-generic-password', '-s', SERVICE, '-a', ACCOUNT, '-w']);
    if (existing && existing.trim()) return decode(existing.trim());
    const fresh = randomBytes(32).toString('base64');
    const ok = await tryRun('security', ['add-generic-password', '-U', '-s', SERVICE, '-a', ACCOUNT, '-w', fresh]);
    if (ok === undefined) throw new Error('keychain write failed');
    return decode(fresh);
  }
}

/** Linux Secret Service via `secret-tool`. */
class SecretTool implements MasterKeySource {
  readonly name = 'secret-service';
  async get(): Promise<Buffer> {
    const existing = await tryRun('secret-tool', ['lookup', 'service', SERVICE, 'account', ACCOUNT]);
    if (existing && existing.trim()) return decode(existing.trim());
    const fresh = randomBytes(32).toString('base64');
    const ok = await tryRun('secret-tool', ['store', '--label=suprov master key', 'service', SERVICE, 'account', ACCOUNT], fresh);
    if (ok === undefined) throw new Error('secret-tool write failed');
    return decode(fresh);
  }
}

/** 0600 key file fallback. */
export class FileMasterKey implements MasterKeySource {
  readonly name = 'key-file';
  constructor(private readonly path: string) {}
  async get(): Promise<Buffer> {
    if (existsSync(this.path)) return decode(readFileSync(this.path, 'utf8').trim());
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const fresh = randomBytes(32).toString('base64');
    writeFileSync(this.path, fresh + '\n', { mode: 0o600 });
    chmodSync(this.path, 0o600);
    return decode(fresh);
  }
}

/** Fixed key, for tests or externally managed secrets (`SUPROV_MASTER_KEY`, base64 32 bytes). */
export class StaticMasterKey implements MasterKeySource {
  readonly name = 'static';
  constructor(private readonly key: Buffer) {}
  async get(): Promise<Buffer> {
    return this.key;
  }
}

function decode(b64: string): Buffer {
  const k = Buffer.from(b64, 'base64');
  if (k.length !== 32) throw new Error('stored master key is not 32 bytes');
  return k;
}

/**
 * Picks the strongest available source: env → OS keychain → key file.
 * Set SUPROV_KEYCHAIN=off to skip OS keychains (CI, containers).
 */
export async function resolveMasterKey(keyFilePath: string): Promise<{ key: Buffer; source: string }> {
  if (process.env.SUPROV_MASTER_KEY) return { key: decode(process.env.SUPROV_MASTER_KEY), source: 'env' };
  const sources: MasterKeySource[] = [];
  if (process.env.SUPROV_KEYCHAIN !== 'off' && !existsSync(keyFilePath)) {
    if (process.platform === 'darwin') sources.push(new MacKeychain());
    else if (process.platform === 'linux') sources.push(new SecretTool());
  }
  sources.push(new FileMasterKey(keyFilePath));
  let lastErr: unknown;
  for (const s of sources) {
    try {
      return { key: await s.get(), source: s.name };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('no master key source available');
}
