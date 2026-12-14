/**
 * api.ts — Tools that consume AST-extracted props/events for ReactViro components.
 *
 * Data flows: indexer/ast.ts runs at index time and persists JSON in
 * files.props_json / files.events_json. These tools just deserialize and
 * format. Components without extracted API surface (extraction failed,
 * non-standard layout, etc.) are reported as such.
 *
 * Tools:
 *   - reactviro_get_component_props
 *   - reactviro_list_props
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { config } from '../../config.js';
import type { StarterDb } from '../db.js';
import { knownTrapLines, knownTrapsSchema, trapsForComponent } from './diagnose.js';
import { eventSchema, propSchema, unknownArgument } from './shared.js';

const P = config.toolPrefix;

interface ExtractedProp {
  name:         string;
  type:         string;
  optional:     boolean;
  default?:     string;
  description?: string;
  since?:       string;
}

interface ExtractedEvent {
  name:         string;
  signature:    string;
  description?: string;
}

function baseNameNoExt(path: string): string {
  const last = path.split('/').pop() ?? path;
  return last.replace(/\.(tsx|ts|jsx|js)$/i, '');
}

function findComponentByName(db: StarterDb, name: string): { path: string; props: ExtractedProp[]; events: ExtractedEvent[] } | null {
  const cleaned = name.replace(/\.(tsx|ts|jsx|js)$/i, '').trim();
  const lower = cleaned.toLowerCase();
  const candidates = [cleaned, lower.startsWith('viro') || lower.startsWith('studio') ? cleaned : `Viro${cleaned}`];

  const rows = db.listApi({ pkg: 'components' });
  for (const cand of candidates) {
    const exact = rows.find(r => baseNameNoExt(r.path).toLowerCase() === cand.toLowerCase());
    if (exact) {
      return {
        path:   exact.path,
        props:  exact.props_json  ? JSON.parse(exact.props_json)  as ExtractedProp[]  : [],
        events: exact.events_json ? JSON.parse(exact.events_json) as ExtractedEvent[] : [],
      };
    }
  }
  return null;
}

/** The doc comment right before the declaration of `name` in `source`, without its comment markers. */
export function componentDocComment(source: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const decl = new RegExp(`^[ \\t]*(?:export[ \\t]+)?(?:default[ \\t]+)?(?:abstract[ \\t]+)?(?:class|function|const|let|var)[ \\t]+${escaped}\\b`, 'm')
    .exec(source);
  if (!decl) return null;
  const before = source.slice(0, decl.index).trimEnd();
  if (!before.endsWith('*/')) return null;
  const start = before.lastIndexOf('/**');
  if (start < 0) return null;
  const body = before.slice(start + 3, -2);
  if (body.includes('*/')) return null;
  const lines = body.split('\n').map(l => l.replace(/^\s*\* ?/, '').trimEnd());
  if (lines[0]?.trim() === '') lines.shift();
  if (lines[0]?.trim() === name) lines.shift();
  const text = lines.join('\n').trim();
  return text || null;
}

const DOC_LINE_CAP = 15;
const isRule = (line: string) => /^\s*[─━═=_-]{8,}\s*$/.test(line);

/**
 * The doc comment as shown above the props table. Sections are an ALL-CAPS
 * heading between two rule lines; one whose heading says REQUIRED is kept
 * whole, the rest share DOC_LINE_CAP lines.
 */
export function formatComponentDoc(doc: string): string {
  const lines = doc.split('\n');
  const required: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (isRule(line)) continue;
    const heading = i > 0 && isRule(lines[i - 1]!) && i + 1 < lines.length && isRule(lines[i + 1]!);
    if (heading && /\bREQUIRED\b/.test(line)) {
      required.push(line.trim());
      let j = i + 2;
      for (; j < lines.length && !isRule(lines[j]!); j++) required.push(lines[j]!);
      i = j - 1;
      continue;
    }
    rest.push(line);
  }
  const trimBlank = (ls: string[]) => ls.join('\n').replace(/^\n+|\n+$/g, '');
  let shown = rest.slice(0, DOC_LINE_CAP);
  const cut = rest.slice(DOC_LINE_CAP).some(l => l.trim() !== '');
  const firstRule = lines.findIndex(isRule);
  const introLines = firstRule < 0 ? 0 : firstRule;
  // End a cut at a paragraph break rather than mid-sentence.
  const lastBreak = shown.map(l => l.trim()).lastIndexOf('');
  if (cut && lastBreak > introLines) shown = shown.slice(0, lastBreak);
  // The intro comes first, then the required block, then what else fits.
  const parts = [
    trimBlank(shown.slice(0, introLines)),
    trimBlank(required),
    trimBlank(shown.slice(introLines)),
    cut ? `_The rest of this doc comment is in the source: ${P}_get_component._` : '',
  ];
  return parts.filter(Boolean).join('\n\n');
}

function suggestComponents(db: StarterDb, name: string, max = 8): string[] {
  const rows = db.listApi({ pkg: 'components' });
  const lower = name.toLowerCase();
  return rows
    .map(r => baseNameNoExt(r.path))
    .filter(b => b.toLowerCase().includes(lower.slice(0, 3)))
    .slice(0, max);
}

export function registerApiTools(server: McpServer, db: StarterDb): void {

  // ── get_component_props ───────────────────────────────────────────────────
  server.registerTool(`${P}_get_component_props`, {
    title: 'Get Component Props Schema',
    description: `Returns the AST-extracted props schema for a ViroReact component (name, type, optionality, JSDoc description, @since tag) and its event handlers (\`on...\` props) with their TypeScript signatures.

This is the source of truth for what props each component accepts. Use it before generating or validating scenes.

Args:
  - name: Component name (e.g. "ViroBox", "Box", "ARScene")
  - response_format: "markdown" (default) | "json"`,
    inputSchema: z.object({
      name:            z.string().min(1),
      response_format: z.enum(['markdown', 'json']).default('markdown'),
    }, { error: unknownArgument(`Unknown argument. ${P}_get_component_props takes \`name\`, one component. To browse components by category, use ${P}_list_components.`) }).strict(),
    outputSchema: z.object({
      component: z.string(),
      path:      z.string(),
      props:     z.array(propSchema),
      events:    z.array(eventSchema),
      doc:       z.string().optional().describe("The component's own doc comment, with any required setup."),
      known_traps: knownTrapsSchema.optional(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ name, response_format }) => {
    const found = findComponentByName(db, name);
    if (!found) {
      const suggestions = suggestComponents(db, name);
      return {
        content: [{ type: 'text', text: `No AST-extracted props for "${name}".${suggestions.length ? `\n\nDid you mean: ${suggestions.join(', ')}` : ''}\n\nNote: extraction can fail for components with non-standard Props layouts. Use ${P}_get_component to read the raw source.` }],
        isError: true,
      };
    }

    const componentName = baseNameNoExt(found.path);
    const file = db.getFile(found.path);
    const rawDoc = file && file !== 'multiple' ? componentDocComment(file.source, componentName) : null;
    const doc = rawDoc ? formatComponentDoc(rawDoc) : null;
    const traps = trapsForComponent(componentName);
    const payload = {
      component: componentName, path: found.path, props: found.props, events: found.events,
      ...(doc ? { doc } : {}),
      ...(traps.length ? { known_traps: traps.map(t => ({ id: t.id, title: t.title })) } : {}),
    };

    if (response_format === 'json') {
      return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
    }

    const lines: string[] = [
      `# ${componentName} Props\n`,
      `_Source: \`${found.path}\`_\n`,
      ...(doc ? [`${doc}\n`] : []),
    ];
    if (found.props.length === 0) {
      lines.push(`_No non-event props extracted._`);
    } else {
      lines.push(`| Prop | Type | Optional | Description |`);
      lines.push(`|------|------|:---:|-------------|`);
      for (const p of found.props) {
        const desc = (p.description ?? '').replace(/\|/g, '\\|').slice(0, 120);
        const since = p.since ? ` _(since ${p.since})_` : '';
        const type = '`' + p.type.replace(/\|/g, '\\|').slice(0, 80) + '`';
        lines.push(`| **${p.name}** | ${type} | ${p.optional ? '✓' : ''} | ${desc}${since} |`);
      }
    }
    if (found.events.length > 0) {
      lines.push(`\n## Events (${found.events.length})\n`);
      for (const e of found.events) {
        lines.push(`- **${e.name}**: \`${e.signature.slice(0, 100)}\`${e.description ? `. ${e.description.slice(0, 120)}` : ''}`);
      }
    }
    lines.push(...knownTrapLines(componentName));
    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: payload,
    };
  });

  // ── list_props ────────────────────────────────────────────────────────────
  server.registerTool(`${P}_list_props`, {
    title: 'Find Components by Prop Name',
    description: `Inverse lookup: given a prop or event handler name (or pattern), returns every component that declares it.

Useful for questions like "which components have a \`castsShadow\` prop?", "what accepts \`physicsBody\`?" or "which components fire \`onAnchorFound\`?".

Args:
  - prop: Prop name or substring (case-insensitive). Examples: "castsShadow", "shaderModifiers", "physics", "position"
  - exact (default false): If true, only return exact name matches.
  - limit: Max components returned (default 50).`,
    inputSchema: z.object({
      prop:  z.string().min(1),
      exact: z.boolean().default(false),
      limit: z.number().int().min(1).max(200).default(50),
    }).strict(),
    outputSchema: z.object({
      prop:  z.string(),
      exact: z.boolean(),
      total: z.number(),
      hits:  z.array(z.object({ component: z.string(), path: z.string(), prop: propSchema })),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ prop, exact, limit }) => {
    const needle = prop.toLowerCase();
    const rows = db.listApi({ pkg: 'components' });
    const hits: { component: string; path: string; prop: ExtractedProp }[] = [];

    for (const r of rows) {
      const props: ExtractedProp[] = r.props_json ? JSON.parse(r.props_json) : [];
      const events: ExtractedEvent[] = r.events_json ? JSON.parse(r.events_json) : [];
      const componentName = baseNameNoExt(r.path);
      for (const p of props) {
        const match = exact ? p.name === prop : p.name.toLowerCase().includes(needle);
        if (match) hits.push({ component: componentName, path: r.path, prop: p });
      }
      for (const e of events) {
        const match = exact ? e.name === prop : e.name.toLowerCase().includes(needle);
        if (match) hits.push({ component: componentName, path: r.path, prop: { name: e.name, type: e.signature, optional: true, description: e.description ?? '(event handler)' } });
      }
      if (hits.length >= limit) break;
    }

    if (hits.length === 0) {
      return {
        content: [{ type: 'text', text: `No components declare a prop${exact ? '' : ' matching'} "${prop}".` }],
        structuredContent: { prop, exact, total: 0, hits },
      };
    }

    const lines: string[] = [`# Components with prop \`${prop}\`${exact ? ' (exact)' : ''}: ${hits.length} match${hits.length !== 1 ? 'es' : ''}\n`];
    const byComponent: Record<string, typeof hits> = {};
    for (const h of hits) (byComponent[h.component] ??= []).push(h);
    for (const [comp, arr] of Object.entries(byComponent).sort()) {
      const props = arr.map(h => `\`${h.prop.name}: ${h.prop.type.slice(0, 60)}\``).join(', ');
      lines.push(`- **${comp}**: ${props}`);
    }
    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: { prop, exact, total: hits.length, hits },
    };
  });
}
