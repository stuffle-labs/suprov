import { useCallback, useEffect, useMemo, useState } from 'react';
import { Navigate, Route, Routes } from 'react-router';
import { ApiError, createClient } from './lib/api';
import { AppContext, type AppCtx } from './lib/app';
import { applyTheme, initialTheme, type Theme } from './lib/theme';
import { clearToken, consumeTokenFragment, getToken, setToken } from './lib/token';
import type { Info } from './lib/types';
import { Shell } from './components/Shell';
import { useReauth } from './components/SsoGate';
import { ToastProvider } from './components/ui';
import { Login } from './pages/Login';
import { Onboarding } from './pages/Onboarding';
import { Providers } from './pages/Providers';
import { Routing } from './pages/Routing';
import { UsagePage } from './pages/Usage';
import { Connect } from './pages/Connect';

export function App() {
  const [token, setTok] = useState<string | undefined>(() => consumeTokenFragment() ?? getToken());
  const [info, setInfo] = useState<Info>();
  const [authError, setAuthError] = useState<string>();
  const [checking, setChecking] = useState(!!token);
  const [theme, setThemeState] = useState<Theme>(initialTheme);
  const reauth = useReauth();

  useEffect(() => applyTheme(theme), [theme]);

  const logout = useCallback(() => {
    clearToken();
    setTok(undefined);
    setInfo(undefined);
  }, []);

  const client = useMemo(
    () =>
      createClient({
        token: () => getToken(),
        onUnauthorized: () => {
          // Identity-provider deployments: an expired session signs in again, never the local token screen
          if (reauth) return reauth();
          setAuthError('That token was rejected. Paste the current access token (run `npm run -s token` in the suprov folder).');
          logout();
        },
        onForbidden: (message) => setAuthError(`Access refused: ${message}`),
      }),
    [logout, reauth],
  );

  const refreshInfo = useCallback(async () => {
    setInfo(await client.info());
  }, [client]);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    setChecking(true);
    client
      .info()
      .then((i) => {
        if (cancelled) return;
        setInfo(i);
        setAuthError(undefined);
      })
      .catch((e) => {
        if (cancelled) return;
        if (!(e instanceof ApiError && e.status === 401)) setAuthError(`Could not reach the gateway: ${(e as Error).message}`);
      })
      .finally(() => !cancelled && setChecking(false));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, client]);

  const connect = (t: string) => {
    setToken(t);
    setAuthError(undefined);
    setTok(t);
  };

  if (reauth && !token) {
    return (
      <div className="grid min-h-screen place-items-center px-4">
        <div className="card max-w-md p-7 text-center">
          <h1 className="text-[20px]">Signed out</h1>
          <p className="mt-2 text-[14px] text-muted">Sign in with your identity provider to open the dashboard.</p>
          <button className="btn btn-primary mt-5" onClick={reauth}>
            Sign in
          </button>
        </div>
      </div>
    );
  }
  if (!token || (!info && !checking && authError)) {
    return (
      <ToastProvider>
        <Login onConnect={connect} error={authError} theme={theme} setTheme={setThemeState} />
      </ToastProvider>
    );
  }
  if (!info) {
    return (
      <div className="grid min-h-screen place-items-center" aria-busy="true">
        <div className="skeleton h-2 w-40" />
      </div>
    );
  }

  const ctx: AppCtx = { client, token, info, refreshInfo, logout, theme, setTheme: setThemeState };
  return (
    <AppContext.Provider value={ctx}>
      <ToastProvider>
        <Shell>
          <Routes>
            <Route path="/" element={<Navigate to={info.keys === 0 && !info.localRuntimes.length ? '/welcome' : '/providers'} replace />} />
            <Route path="/welcome" element={<Onboarding />} />
            <Route path="/providers" element={<Providers />} />
            <Route path="/routing" element={<Routing />} />
            <Route path="/usage" element={<UsagePage />} />
            <Route path="/connect" element={<Connect />} />
            <Route path="*" element={<Navigate to="/providers" replace />} />
          </Routes>
        </Shell>
      </ToastProvider>
    </AppContext.Provider>
  );
}
