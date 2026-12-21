import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { beginSignIn, completeSignIn, loadAuthConfig, type UiAuthConfig } from '../lib/oidc';
import { clearToken, getToken } from '../lib/token';
import { Mark } from './Mark';

type Oidc = Extract<UiAuthConfig, { mode: 'oidc' }>;

/** Signs in again through the identity provider; null on local-token deployments (App shows its token screen). */
const ReauthContext = createContext<(() => void) | null>(null);
export const useReauth = () => useContext(ReauthContext);

/**
 * Resolves how the dashboard signs in. Local-token deployments render children unchanged (App shows its own
 * token screen). Identity-provider deployments complete /callback, or redirect to sign in, before rendering.
 */
export function SsoGate({ children }: { children: ReactNode }) {
  const [cfg, setCfg] = useState<UiAuthConfig>();
  const [error, setError] = useState<string>();
  const [ready, setReady] = useState(false);

  useEffect(() => {
    void loadAuthConfig().then(setCfg);
  }, []);

  useEffect(() => {
    if (!cfg) return;
    if (cfg.mode === 'token') return setReady(true);
    const oidc = cfg as Oidc;
    const run = async () => {
      if (location.pathname === '/callback') {
        const back = await completeSignIn(oidc);
        history.replaceState(null, '', back);
        return setReady(true);
      }
      if (getToken()) return setReady(true);
      await beginSignIn(oidc);
    };
    run().catch((e: Error) => setError(e.message));
  }, [cfg]);

  const reauth = useCallback(() => {
    if (cfg?.mode !== 'oidc') return;
    clearToken();
    setReady(false);
    beginSignIn(cfg as Oidc).catch((e: Error) => setError(e.message));
  }, [cfg]);

  if (error)
    return (
      <div className="grid min-h-screen place-items-center px-4">
        <div className="card max-w-md p-7 text-center">
          <Mark size={40} />
          <h1 className="mt-4 text-[20px]">Sign-in did not complete</h1>
          <p className="mt-2 text-[14px] text-muted">{error}</p>
          <button className="btn btn-primary mt-5" onClick={() => cfg?.mode === 'oidc' && void beginSignIn(cfg, { fresh: true })}>
            Sign in again
          </button>
        </div>
      </div>
    );
  if (!ready)
    return (
      <div className="grid min-h-screen place-items-center" aria-busy="true">
        <div className="skeleton h-2 w-40" />
      </div>
    );
  return <ReauthContext.Provider value={cfg?.mode === 'oidc' ? reauth : null}>{children}</ReauthContext.Provider>;
}
