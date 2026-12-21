import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { IconSend, IconStop } from '../components/Icons';
import { CopyButton, Eyebrow, PageHeader, Toggle } from '../components/ui';
import { streamChat, type StreamResult } from '../lib/api';
import { publicBaseUrl, useApp } from '../lib/app';

type Tab = 'curl' | 'js' | 'python' | 'extension';
const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'curl', label: 'curl' },
  { id: 'js', label: 'OpenAI SDK · JS' },
  { id: 'python', label: 'OpenAI SDK · Python' },
  { id: 'extension', label: 'Browser extension' },
];

const MODELS = ['auto', 'auto:fast', 'auto:reasoning', 'auto:private', 'auto:free'];

export function snippets(baseUrl: string, token: string) {
  return {
    curl: `curl ${baseUrl}/chat/completions \\
  -H "Authorization: Bearer ${token}" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"auto","messages":[{"role":"user","content":"Hello"}],"stream":true}'`,
    js: `import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: '${baseUrl}',
  apiKey: '${token}',
});

const stream = await client.chat.completions.create({
  model: 'auto',
  messages: [{ role: 'user', content: 'Hello' }],
  stream: true,
});
for await (const chunk of stream) process.stdout.write(chunk.choices[0]?.delta?.content ?? '');`,
    python: `from openai import OpenAI

client = OpenAI(
    base_url="${baseUrl}",
    api_key="${token}",
)

stream = client.chat.completions.create(
    model="auto",
    messages=[{"role": "user", "content": "Hello"}],
    stream=True,
)
for chunk in stream:
    print(chunk.choices[0].delta.content or "", end="")`,
  };
}

export function Connect() {
  const { token, info } = useApp();
  const baseUrl = publicBaseUrl(info);
  const [tab, setTab] = useState<Tab>('curl');
  const [reveal, setReveal] = useState(false);
  const shownToken = reveal ? token : token.slice(0, 6) + '•'.repeat(Math.max(8, Math.min(24, token.length - 10))) + token.slice(-4);
  const code = snippets(baseUrl, reveal ? token : '$SUPROV_TOKEN');

  return (
    <>
      <PageHeader eyebrow="Connect" title="Point any OpenAI-compatible client here">
        Use the base URL and access token below anywhere that accepts a custom OpenAI endpoint. Ask for <code className="mono text-ink">auto</code> and suprov picks a provider with headroom.
      </PageHeader>

      <div className="rise grid gap-4 md:grid-cols-2">
        <CredCard label="Base URL" value={baseUrl} display={baseUrl} />
        <CredCard
          label="API key (local access token)"
          value={token}
          display={shownToken}
          extra={
            <label className="flex items-center gap-2 text-[12.5px] text-muted">
              <Toggle checked={reveal} onChange={setReveal} label="Reveal token" /> Reveal
            </label>
          }
        />
      </div>

      <section className="card rise mt-6 p-6" aria-labelledby="snip-h">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <h2 id="snip-h" className="text-[18px]">
            Snippets
          </h2>
          <div className="seg max-w-full overflow-x-auto" role="tablist" aria-label="Snippet language">
            {TABS.map((t) => (
              <button key={t.id} role="tab" id={`snip-${t.id}`} aria-selected={tab === t.id} aria-controls="snip-panel" onClick={() => setTab(t.id)}>
                {t.label}
              </button>
            ))}
          </div>
        </div>
        <div id="snip-panel" role="tabpanel" aria-labelledby={`snip-${tab}`} className="mt-4">
          {tab === 'extension' ? (
            <div className="grid gap-4 lg:grid-cols-[1fr_1.1fr]">
              <div className="text-[14px] leading-relaxed text-ink-2">
                <p>
                  Many AI browser extensions and desktop apps have a <strong>Custom endpoint</strong> (or “OpenAI-compatible provider”) setting. Fill in these fields:
                </p>
                <p className="mt-3 text-[13px] text-muted">
                  If the extension calls from its own origin (for example <code className="mono">chrome-extension://…</code>), add that origin to <code className="mono">corsOrigins</code> in{' '}
                  <code className="mono">~/.suprov/config.json</code> and restart.
                </p>
              </div>
              <dl className="card-flat divide-y divide-line">
                {[
                  ['Provider / type', 'OpenAI-compatible (Custom)'],
                  ['Base URL / Endpoint', baseUrl],
                  ['API key', reveal ? token : shownToken, token],
                  ['Model', 'auto'],
                ].map(([k, v, copyVal]) => (
                  <div key={k} className="flex items-center gap-3 px-4 py-3">
                    <dt className="w-36 shrink-0 text-[12.5px] font-semibold text-muted">{k}</dt>
                    <dd className="mono min-w-0 flex-1 truncate text-[13px] text-ink">{v}</dd>
                    <CopyButton text={copyVal ?? v} label="Copy" />
                  </div>
                ))}
              </dl>
            </div>
          ) : (
            <div className="relative">
              <pre className="code pr-28">{code[tab]}</pre>
              <div className="absolute right-3 top-3">
                <CopyButton text={snippets(baseUrl, token)[tab]} label="Copy" />
              </div>
              {!reveal && (
                <p className="mt-2 text-[12.5px] text-muted">
                  The token is shown as <code className="mono">$SUPROV_TOKEN</code>; Copy inserts the real one.
                </p>
              )}
            </div>
          )}
        </div>
      </section>

      <TestPrompt />
    </>
  );
}

function CredCard({ label, value, display, extra }: { label: string; value: string; display: string; extra?: ReactNode }) {
  return (
    <div className="card p-5">
      <div className="flex items-center justify-between gap-3">
        <Eyebrow>{label}</Eyebrow>
        {extra}
      </div>
      <div className="mt-3 flex items-center gap-3">
        <code className="mono min-w-0 flex-1 truncate rounded-[var(--radius-sm)] bg-paper-2 px-3 py-2.5 text-[13.5px] text-ink" title={display}>
          {display}
        </code>
        <CopyButton text={value} />
      </div>
    </div>
  );
}

function TestPrompt() {
  const { client } = useApp();
  const id = useId();
  const [prompt, setPrompt] = useState('In two sentences, what is a capacity-aware model gateway?');
  const [model, setModel] = useState('auto');
  const [out, setOut] = useState('');
  const [meta, setMeta] = useState<StreamResult & { ms?: number }>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const abort = useRef<AbortController | null>(null);

  useEffect(() => () => abort.current?.abort(), []);

  async function run() {
    abort.current?.abort();
    const ac = new AbortController();
    abort.current = ac;
    setBusy(true);
    setOut('');
    setError(undefined);
    setMeta(undefined);
    const t0 = performance.now();
    try {
      const m = await streamChat(client, { model, messages: [{ role: 'user', content: prompt }], max_tokens: 400 }, (d) => setOut((o) => o + d), ac.signal);
      setMeta({ ...m, ms: Math.round(performance.now() - t0) });
    } catch (e) {
      if ((e as Error).name !== 'AbortError') setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card rise mt-6 p-6" aria-labelledby="test-h">
      <h2 id="test-h" className="text-[18px]">
        Live test
      </h2>
      <p className="mt-1 text-[13px] text-muted">Streams a real response through the gateway — it counts toward usage like any client.</p>
      <form
        className="mt-4 flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (busy) abort.current?.abort();
          else void run();
        }}
      >
        <label className="sr-only" htmlFor={`${id}-p`}>
          Prompt
        </label>
        <textarea
          id={`${id}-p`}
          className="field"
          rows={3}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              if (!busy) void run();
            }
          }}
        />
        <div className="flex flex-wrap items-center gap-2">
          <label className="sr-only" htmlFor={`${id}-m`}>
            Model
          </label>
          <select id={`${id}-m`} className="field mono !h-[38px] !w-auto" value={model} onChange={(e) => setModel(e.target.value)}>
            {MODELS.map((m) => (
              <option key={m}>{m}</option>
            ))}
          </select>
          <button className="btn btn-primary" disabled={!busy && !prompt.trim()}>
            {busy ? (
              <>
                <IconStop size={15} /> Stop
              </>
            ) : (
              <>
                <IconSend size={15} /> Send
              </>
            )}
          </button>
          <span className="text-[12px] text-muted">⌘/Ctrl + Enter</span>
        </div>
      </form>
      {(out || busy || error) && (
        <div className="mt-4">
          <div className={`code min-h-[96px] whitespace-pre-wrap font-sans text-[14px] ${busy ? 'caret' : ''}`} aria-live="polite" aria-busy={busy}>
            {out}
            {!out && busy && <span className="text-muted">Routing…</span>}
          </div>
          {error && (
            <p className="mt-2 text-[13px] text-bad" role="alert">
              {error}
            </p>
          )}
          {meta && (
            <div className="mt-3 flex flex-wrap gap-1.5">
              {meta.model && <span className="chip chip-signal mono">{meta.model}</span>}
              {meta.attempts && <span className="chip">attempts {meta.attempts}</span>}
              {meta.ms !== undefined && <span className="chip num">{meta.ms} ms</span>}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
