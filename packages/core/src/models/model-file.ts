type Entry = Record<string, unknown>;

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Where a model listing keeps its entries: OpenAI-style `{ data: [...] }`, `{ models: [...] }`, or a bare array. */
const ENTRY_SOURCES: Array<(b: any) => unknown[] | undefined> = [(b) => (Array.isArray(b) ? b : undefined), (b) => b?.data, (b) => b?.models];

/** The API types an entry declares (`api_types: [...]` or a single `api_type`), lower-cased; empty when it declares none. */
function apiTypes(e: Entry): string[] {
  return [...list(e.api_types), e.api_type].map(str).filter((t): t is string => !!t).map((t) => t.toLowerCase());
}

/**
 * Model ids from a saved model listing (OpenAI-style `GET /models` output or a richer gateway export), for a
 * key's `models` field. Ids come from `id`, else `name`. When `apiType` is given, entries that declare API types
 * are kept only if one of them matches; entries that declare none are kept. Pure; reads data, runs nothing.
 */
export function modelIdsFromListing(body: unknown, opts: { apiType?: string } = {}): string[] {
  const entries = ENTRY_SOURCES.map((f) => f(body)).find((v) => Array.isArray(v)) ?? [];
  const want = opts.apiType?.toLowerCase();
  const ids = new Set<string>();
  for (const raw of entries) {
    const e = (typeof raw === 'string' ? { id: raw } : raw) as Entry;
    if (!e || typeof e !== 'object') continue;
    const id = str(e.id) ?? str(e.name);
    if (!id) continue;
    const types = apiTypes(e);
    if (want && types.length && !types.includes(want)) continue;
    ids.add(id);
  }
  return [...ids];
}
