#!/usr/bin/env node
// node:sqlite is stable in practice on Node 22.13+ but still emits an ExperimentalWarning; hide only that one.
const original = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const msg = typeof warning === 'string' ? warning : warning?.message;
  if (/SQLite is an experimental feature/.test(msg ?? '')) return;
  return (original as (...a: unknown[]) => void)(warning, ...rest);
}) as typeof process.emitWarning;

await import('./main.js');
