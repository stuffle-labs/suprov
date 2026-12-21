import type { Plugin } from 'vite';
export function brandGuard(): Plugin;
export function loadDenyHashes(checker?: string): Set<string>;
export function tokens(text: string): Set<string>;
export function scanDir(dir: string, hashes?: Set<string>): string[];
