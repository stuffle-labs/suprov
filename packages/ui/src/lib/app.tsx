import { createContext, useContext } from 'react';
import type { Client } from './api';
import type { Info } from './types';
import type { Theme } from './theme';

export interface AppCtx {
  client: Client;
  token: string;
  info?: Info;
  refreshInfo: () => Promise<void>;
  logout: () => void;
  theme: Theme;
  setTheme: (t: Theme) => void;
}

export const AppContext = createContext<AppCtx | null>(null);

export function useApp(): AppCtx {
  const c = useContext(AppContext);
  if (!c) throw new Error('useApp outside AppContext');
  return c;
}

/** Base URL clients should use. The gateway reports its bind address; the browser's origin is what works from here. */
export function publicBaseUrl(info?: Info): string {
  if (typeof location !== 'undefined' && /^https?:$/.test(location.protocol) && location.host) return `${location.origin}/v1`;
  return info?.baseUrl ?? 'http://127.0.0.1:8787/v1';
}
