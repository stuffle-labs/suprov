import { loadOrInitConfig, paths, SuprovConfig, type SuprovConfigInput } from './config.js';
import { loadEdition } from './edition/load.js';
import { Gateway } from './gateway.js';
import { resolveMasterKey } from './secrets/master-key.js';
import { SqliteStore } from './store/sqlite.js';
import { createLogger, type Logger } from './util/log.js';

export interface BootOptions {
  home?: string;
  /** Overrides applied on top of the persisted config (not saved). */
  overrides?: Partial<SuprovConfigInput>;
  logger?: Logger;
}

/** Builds a ready-to-start gateway from ~/.suprov (config, encrypted keystore, sqlite store, edition). */
export async function createGateway(opts: BootOptions = {}): Promise<{ gateway: Gateway; created: boolean; masterKeySource: string }> {
  const { config: base, created, paths: p } = loadOrInitConfig(opts.home);
  const edition = await loadEdition();
  const config = SuprovConfig.parse({ ...base, ...(edition.configOverrides ?? {}), ...(opts.overrides ?? {}) });
  const { key, source } = await resolveMasterKey(p.masterKeyFile);
  const logger = opts.logger ?? createLogger();
  const store = (await edition.store?.({ config, home: p.home, logger })) ?? new SqliteStore(p.db);
  const gateway = new Gateway({
    config,
    store,
    masterKey: key,
    home: p.home,
    edition,
    logger,
  });
  await gateway.init();
  return { gateway, created, masterKeySource: source };
}

export { paths };
