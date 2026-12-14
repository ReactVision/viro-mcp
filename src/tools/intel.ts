/**
 * intel.ts — Architecture & intelligence tools.
 *
 * Tools:
 *   - reactviro_get_overview      Entry point for first-time exploration
 *   - reactviro_find_symbol       Locate a symbol with definitions vs usages
 *   - reactviro_find_native_bridge  Names a JS prop likely has in the
 *                                  native code
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { config } from '../../config.js';
import type { StarterDb } from '../db.js';
import { referenceDocs } from './domain.js';
import { docEntrySchema, searchHitSchema, unknownArgument, whenMissing } from './shared.js';

const P = config.toolPrefix;

const SYMBOL_REQUIRED =
  '`symbol` is required: the JS-side prop, event, method or component name to trace, e.g. "onAnchorFound" or "ViroARImageMarker".';

// ─── Bridge hint mapping ──────────────────────────────────────────────────────

/** Heuristic: the names a JS-side prop or method likely has in the native code. */
function bridgeHints(symbol: string): { native_keyword: string; rationale: string }[] {
  const hints: { native_keyword: string; rationale: string }[] = [];

  // Most events cross the bridge as `on<Name>Viro`; a few newer ones keep their JS name.
  if (/^on[A-Z]/.test(symbol)) {
    const snake = symbol
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
      .toUpperCase();
    hints.push({
      native_keyword: `${symbol}Viro`,
      rationale: `Event handler: the component passes it to the native view as \`${symbol}Viro\`, exported with RCT_EXPORT_VIEW_PROPERTY on iOS and named in ViroEvents on Android.`,
    });
    hints.push({
      native_keyword: snake,
      rationale: `Event handler: the Android constant in ViroEvents.java, usually \`${snake}\`.`,
    });
    hints.push({
      native_keyword: symbol,
      rationale: 'Event handler: a few events (onUpdate, onPressIn and others) keep their JS name on the native side.',
    });
  }

  // Material props (lightingModel, shaderModifiers, etc.)
  if (/material|shader|lighting|pbr/i.test(symbol)) {
    hints.push({
      native_keyword: symbol,
      rationale: 'Material/shader prop — likely flows through VROMaterial / shader chunk system.',
    });
  }

  // Physics props
  if (/physics|body|collision/i.test(symbol)) {
    hints.push({
      native_keyword: symbol,
      rationale: 'Physics — Bullet3 wrapper in virocore. Search there for the binding.',
    });
  }

  // Camera / tracking
  if (/anchor|tracking|plane|image.*marker/i.test(symbol)) {
    hints.push({
      native_keyword: symbol,
      rationale: 'AR tracking — ARKit (iOS) / ARCore (Android) integration layer.',
    });
  }

  // Generic fallback
  if (hints.length === 0) {
    hints.push({
      native_keyword: symbol,
      rationale: 'Generic — search verbatim across virocore (C++), viro_bridge (JNI), and iOS bridges.',
    });
  }

  return hints;
}

// ─── Tool registration ────────────────────────────────────────────────────────

export function registerIntelTools(server: McpServer, db: StarterDb): void {

  // ── get_overview ──────────────────────────────────────────────────────────
  server.registerTool(`${P}_get_overview`, {
    title: 'ViroReact Project Overview',
    description: `High-level architecture report — packages indexed, docs available, and the tools to use to drill in. Start here when exploring ViroReact for the first time.`,
    inputSchema: z.object({}).strict(),
    outputSchema: z.object({
      generated_at: z.string().describe('When the knowledge base was built.'),
      file_count:   z.number(),
      doc_count:    z.number(),
      packages:     z.array(z.object({ pkg: z.string(), files: z.number(), bytes: z.number() })),
      docs:         z.array(docEntrySchema),
      report:       z.string(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async () => {
    const meta = db.meta();
    const docs = db.listDocs();
    const pkgs = db.db.prepare<[], { pkg: string; n: number; bytes: number }>(`
      SELECT pkg, COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes
      FROM files GROUP BY pkg ORDER BY pkg
    `).all();

    const ageDays = meta.generated_at
      ? Math.floor((Date.now() - new Date(meta.generated_at).getTime()) / 86_400_000)
      : null;

    const allDocs = [...docs, ...referenceDocs()].map(d => ({ name: d.name, path: d.path }));
    const lines: string[] = [
      `# ${config.projectName} — Overview\n`,
      `**Generated:**    ${meta.generated_at}${ageDays !== null ? ` (${ageDays}d ago${ageDays > 30 ? ' — ⚠ stale' : ''})` : ''}`,
      `**Files:**        ${meta.file_count} · **Docs:** ${meta.doc_count}\n`,
      `## Packages`,
      ...pkgs.map(p => `- **${p.pkg}** — ${p.n} files · ${(p.bytes / 1024).toFixed(0)} KB`),
      `\n## Description\n${config.projectDescription}\n`,
      `## Available docs (read with ${P}_get_docs)`,
      ...allDocs.map(d => `- **${d.name}**: \`${d.path}\``),
      `\n## Suggested next tools`,
      `- Write a scene: \`${P}_list_examples\` and \`${P}_get_component_props\` for each component you use, then \`${P}_validate_scene\` with the target \`platforms\``,
      `- Debug: \`${P}_diagnose_error\`, \`${P}_changelog_since\``,
      `- Look things up: \`${P}_search\`, \`${P}_list_components\`, \`${P}_get_platform_matrix\`, \`${P}_find_symbol\`, \`${P}_list_files\``,
    ];
    const report = lines.join('\n');
    return {
      content: [{ type: 'text', text: report }],
      structuredContent: {
        generated_at: meta.generated_at,
        file_count: meta.file_count,
        doc_count: meta.doc_count,
        packages: pkgs.map(p => ({ pkg: p.pkg, files: p.n, bytes: p.bytes })),
        docs: allDocs,
        report,
      },
    };
  });

  // ── find_symbol ───────────────────────────────────────────────────────────
  server.registerTool(`${P}_find_symbol`, {
    title: 'Find Symbol',
    description: `Locates a symbol (function, class, type, interface, const, component) across the codebase. Returns its definition(s) separated from call sites.

Args:
  - name: Symbol name (case-sensitive, matched at word boundaries).
  - pkg (optional): Restrict to one package.
  - limit: Max results (default 60).`,
    inputSchema: z.object({
      name:  z.string().min(1),
      pkg:   z.string().optional(),
      limit: z.number().int().min(1).max(200).default(60),
    }).strict(),
    outputSchema: z.object({
      name: z.string(),
      defs: z.array(searchHitSchema),
      uses: z.array(searchHitSchema),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ name, pkg, limit }) => {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const hits = db.search({ query: `\\b${esc}\\b`, pkg, limit: limit * 2 });
    const defRe = new RegExp(`\\bexport\\s+(?:async\\s+|default\\s+)?(function|class|const|let|var|interface|type|enum|abstract\\s+class)\\s+${esc}\\b`);

    const defs: typeof hits = [];
    const uses: typeof hits = [];
    for (const h of hits) {
      if (defRe.test(h.text)) defs.push(h);
      else uses.push(h);
      if (defs.length + uses.length >= limit) break;
    }

    const lines: string[] = [
      `# Symbol: \`${name}\` — ${defs.length} def${defs.length !== 1 ? 's' : ''} / ${uses.length} use${uses.length !== 1 ? 's' : ''}\n`,
    ];
    if (defs.length > 0) {
      lines.push(`## Definitions\n`);
      for (const d of defs) lines.push(`- **${d.path}**:${d.line} — \`${d.text.slice(0, 160)}\``);
    }
    if (uses.length > 0) {
      lines.push(`\n## Usages\n`);
      for (const u of uses) lines.push(`- **${u.path}**:${u.line} — \`${u.text.slice(0, 160)}\``);
    }
    if (defs.length + uses.length === 0) lines.push(`No matches.`);

    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: { name, defs, uses },
    };
  });

  // ── find_native_bridge ────────────────────────────────────────────────────
  server.registerTool(`${P}_find_native_bridge`, {
    title: 'Find Native-side Bridge Hints',
    description: `Given a JS-side prop, event, or method name, suggests the names it likely has in ViroReact's native code (the virocore C++ engine, the Android JNI bridge, the iOS bridge), each with the reason, and lists where it appears in the JS API. It does not search the native code itself, which this server does not index; the names are for searching a native checkout.

Args:
  - symbol: JS-side prop, event, or method (e.g. "onAnchorFound", "shaderModifiers", "physicsBody")
  - include_js_side (default true): Also include occurrences in the JS-side ViroReact corpus, to confirm where the prop is defined.`,
    inputSchema: z.object({
      symbol:          z.string({ error: whenMissing(SYMBOL_REQUIRED) }).min(1, SYMBOL_REQUIRED),
      include_js_side: z.boolean().default(true),
    }, { error: unknownArgument(`Unknown argument. ${P}_find_native_bridge takes \`symbol\` and optional \`include_js_side\`.`) }).strict(),
    outputSchema: z.object({
      symbol: z.string(),
      hints:  z.array(z.object({ native_keyword: z.string(), rationale: z.string() })),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ symbol, include_js_side }) => {
    const hints = bridgeHints(symbol);
    const lines: string[] = [
      `# Native bridge hints for \`${symbol}\`\n`,
      `_This server indexes the public TypeScript API only; these are the names to look for in the native code._\n`,
      `## Suggested search keywords (native side)\n`,
    ];
    for (const h of hints) {
      lines.push(`- **\`${h.native_keyword}\`** — ${h.rationale}`);
    }

    if (include_js_side) {
      const esc = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const jsHits = db.search({ query: `\\b${esc}\\b`, limit: 12 });
      lines.push(`\n## JS-side occurrences in @reactvision/react-viro (${jsHits.length})\n`);
      if (jsHits.length === 0) {
        lines.push(`_No matches in the indexed JS corpus. Symbol may live only on the native side._`);
      } else {
        for (const h of jsHits) {
          lines.push(`- **${h.path}**:${h.line} — \`${h.text.slice(0, 160)}\``);
        }
      }
    }

    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: { symbol, hints },
    };
  });
}
