import { serve, type ServerType } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import type { Gateway } from '../gateway.js';
import { createApp } from './app.js';
import { isLoopbackHost } from './middleware.js';

export interface RunningServer {
  server: ServerType;
  port: number;
  host: string;
  url: string;
  close(): Promise<void>;
}

/** Refuses to expose the API beyond loopback without token auth. */
export function assertSafeBind(gw: Gateway): void {
  const { host, requireToken, accessToken } = gw.config;
  if (!isLoopbackHost(host) && (!requireToken || !accessToken) && gw.edition.name === 'public') {
    throw new Error(`refusing to bind ${host}: binding beyond localhost requires the access token (requireToken: true)`);
  }
}

export async function startServer(gw: Gateway): Promise<RunningServer> {
  assertSafeBind(gw);
  const app = createApp(gw);
  const server = await new Promise<ServerType>((resolveP, reject) => {
    const s = serve({ fetch: app.fetch, hostname: gw.config.host, port: gw.config.port }, () => resolveP(s));
    s.once('error', reject);
  });
  const addr = server.address() as AddressInfo;
  const host = gw.config.host;
  const url = `http://${host.includes(':') ? `[${host}]` : host}:${addr.port}`;
  return {
    server,
    port: addr.port,
    host,
    url,
    close: () =>
      new Promise<void>((r) => {
        (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
        server.close(() => r());
      }),
  };
}
