import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WorkflowTemplate, type WorkflowTemplate as Template } from '../../catalogue/schema.js';
import { UpstreamError } from '../protocol/types.js';

export interface TemplateIssue {
  file: string;
  message: string;
}

/**
 * Loads workflow templates (ComfyUI API-format graphs plus a parameter map) from a directory of JSON
 * files. A file may target specific providers with `"providers": ["<provider-id>"]`; otherwise it applies to
 * every provider whose protocol runs workflows.
 */
export function loadWorkflowTemplates(dir: string): { templates: Array<Template & { providers?: string[] }>; issues: TemplateIssue[] } {
  const templates: Array<Template & { providers?: string[] }> = [];
  const issues: TemplateIssue[] = [];
  if (!existsSync(dir)) return { templates, issues };
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
    const file = join(dir, f);
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      const name = (raw.name as string | undefined) ?? f.replace(/\.json$/, '');
      const t = WorkflowTemplate.parse({ ...raw, name });
      const providers = Array.isArray(raw.providers) ? (raw.providers as unknown[]).map(String) : undefined;
      templates.push({ ...t, ...(providers ? { providers } : {}) });
    } catch (err) {
      issues.push({ file, message: err instanceof Error ? err.message : String(err) });
    }
  }
  return { templates, issues };
}

type Graph = Record<string, { inputs?: Record<string, unknown>; class_type?: string }>;

/**
 * Applies caller inputs to a template copy. Only parameters declared in the template's map can be set;
 * anything else is refused so callers cannot rewrite arbitrary nodes.
 */
export function instantiate(t: Template, inputs: Record<string, string | number | boolean>, random: () => number = Math.random): Graph {
  const graph = structuredClone(t.workflow) as Graph;
  const values: Record<string, string | number | boolean> = { ...t.defaults, ...inputs };
  for (const k of Object.keys(inputs)) {
    if (!t.params[k]) throw new UpstreamError(`workflow ${t.name} has no parameter "${k}" (allowed: ${Object.keys(t.params).join(', ') || 'none'})`, 'client', 400);
  }
  if (t.params.seed && values.seed === undefined) values.seed = Math.floor(random() * 2 ** 32);
  for (const [name, target] of Object.entries(t.params)) {
    if (values[name] === undefined) continue;
    const node = graph[target.node];
    if (!node) throw new UpstreamError(`workflow ${t.name}: parameter "${name}" targets missing node ${target.node}`, 'client', 400);
    node.inputs = { ...(node.inputs ?? {}), [target.field]: values[name] };
  }
  return graph;
}
