import { createInterface, type Interface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import * as p from '@clack/prompts';

/** Marker returned when the person cancels (Ctrl+C / Esc / end of input). */
export const CANCEL = Symbol('cancel');
export type Answer<T> = T | typeof CANCEL;

export interface Choice<T extends string> {
  value: T;
  label: string;
  hint?: string;
}

/**
 * The wizard's only way to talk to a person. Secrets are read through `secret`, which never echoes; no
 * implementation writes an answer back to the output or a log.
 */
export interface Prompter {
  info(title: string, body: string): void;
  log(line: string): void;
  select<T extends string>(message: string, choices: Choice<T>[], initial?: T): Promise<Answer<T>>;
  multiselect<T extends string>(message: string, choices: Choice<T>[], initial?: T[]): Promise<Answer<T[]>>;
  text(message: string, validate?: (v: string) => string | undefined): Promise<Answer<string>>;
  secret(message: string, validate?: (v: string) => string | undefined): Promise<Answer<string>>;
  confirm(message: string, initial?: boolean): Promise<Answer<boolean>>;
  spin<T>(message: string, task: () => Promise<T>): Promise<T>;
  close(): void;
}

/** Interactive terminal prompts (clack): arrow-key menus and a masked secret prompt. */
export function clackPrompter(): Prompter {
  const wrap = <T>(v: T | symbol): Answer<T> => (p.isCancel(v) ? CANCEL : (v as T));
  return {
    info: (title, body) => p.note(body, title),
    log: (line) => p.log.message(line),
    select: async (message, choices, initial) => wrap(await p.select({ message, options: choices as never, initialValue: initial })),
    multiselect: async (message, choices, initial) => wrap(await p.multiselect({ message, options: choices as never, initialValues: initial, required: false })),
    text: async (message, validate) => wrap(await p.text({ message, validate })),
    secret: async (message, validate) => wrap(await p.password({ message, mask: '•', validate })),
    confirm: async (message, initial = true) => wrap(await p.confirm({ message, initialValue: initial })),
    spin: async (message, task) => {
      const s = p.spinner();
      s.start(message);
      try {
        const r = await task();
        s.stop(message);
        return r;
      } catch (err) {
        s.stop(`${message} failed`);
        throw err;
      }
    },
    close: () => {},
  };
}

/**
 * Plain line prompts for piped input (no TTY): one answer per line. Menus take a number, a value or a
 * comma-separated list; a secret line is consumed without being written anywhere.
 */
export function linePrompter(input: Readable, output: Writable): Prompter {
  const rl: Interface = createInterface({ input, terminal: false });
  const queue: string[] = [];
  const waiters: Array<(l: string | undefined) => void> = [];
  let ended = false;
  rl.on('line', (l) => (waiters.length ? waiters.shift()!(l) : queue.push(l)));
  rl.on('close', () => {
    ended = true;
    while (waiters.length) waiters.shift()!(undefined);
  });
  const next = () => (queue.length ? Promise.resolve<string | undefined>(queue.shift()) : ended ? Promise.resolve(undefined) : new Promise<string | undefined>((r) => waiters.push(r)));
  const say = (s: string) => output.write(s + '\n');

  async function ask(message: string, validate?: (v: string) => string | undefined): Promise<Answer<string>> {
    for (let attempt = 0; attempt < 3; attempt++) {
      say(`? ${message}`);
      const line = await next();
      if (line === undefined) return CANCEL;
      const problem = validate?.(line);
      if (!problem) return line;
      say(`  ${problem}`);
    }
    return CANCEL;
  }

  function pick<T extends string>(choices: Choice<T>[], token: string): T | undefined {
    const t = token.trim();
    const n = Number(t);
    if (Number.isInteger(n) && n >= 1 && n <= choices.length) return choices[n - 1].value;
    return choices.find((c) => c.value === t)?.value;
  }
  const list = <T extends string>(choices: Choice<T>[]) => choices.forEach((c, i) => say(`  ${i + 1}) ${c.label}${c.hint ? ` — ${c.hint}` : ''}`));

  return {
    info: (title, body) => say(`\n── ${title} ──\n${body}`),
    log: say,
    async select(message, choices, initial) {
      list(choices);
      const a = await ask(message, (v) => (!v.trim() && initial) || pick(choices, v) ? undefined : 'pick one of the numbers above');
      return a === CANCEL ? CANCEL : (pick(choices, a) ?? initial!);
    },
    async multiselect(message, choices, initial = []) {
      list(choices);
      const parse = (v: string) => v.split(',').map((x) => x.trim()).filter(Boolean);
      const a = await ask(`${message} (comma-separated numbers; empty for ${initial.length ? 'the default' : 'none'})`, (v) => (parse(v).every((t) => pick(choices, t)) ? undefined : 'unknown choice'));
      if (a === CANCEL) return CANCEL;
      const picked = parse(a).map((t) => pick(choices, t)!);
      return picked.length ? picked : initial;
    },
    text: (message, validate) => ask(message, validate),
    // The line was read from the pipe and is only returned to the caller.
    secret: (message, validate) => ask(`${message} (input hidden)`, validate),
    async confirm(message, initial = true) {
      const a = await ask(`${message} [${initial ? 'Y/n' : 'y/N'}]`, (v) => (/^(y|yes|n|no|)$/i.test(v.trim()) ? undefined : 'answer y or n'));
      return a === CANCEL ? CANCEL : a.trim() ? /^y/i.test(a.trim()) : initial;
    },
    async spin(message, task) {
      say(`… ${message}`);
      return task();
    },
    close: () => rl.close(),
  };
}
