/**
 * diagnose.ts — reactviro_diagnose_error.
 *
 * Matches a caller-supplied error message/stack trace against curated
 * "known traps" (data/known-traps.json — symptom -> cause -> fix, edited by
 * hand, same pattern as ar-domain.json/platform-matrix.json) and falls back
 * to a full-text search of the indexed docs/changelog for anything the
 * curated list doesn't cover. Read-only: no code execution, just lookups.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { readFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { config } from '../../config.js';
import type { StarterDb } from '../db.js';
import { searchHitSchema } from './shared.js';

const P = config.toolPrefix;

export interface KnownTrap {
  id: string;
  title: string;
  symptoms: string[];
  explanation: string;
  fix: string;
  affects: string[];
  source: string;
  /** Components whose get_component and get_component_props list this trap. */
  components?: string[];
}

interface KnownTrapsFile {
  traps: KnownTrap[];
}

let trapsCache: KnownTrap[] | null = null;
export function loadTraps(): KnownTrap[] {
  if (trapsCache) return trapsCache;
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(__dirname, '..', '..', '..', 'data', 'known-traps.json'),
    join(__dirname, '..', '..', 'data', 'known-traps.json'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) {
      try {
        trapsCache = (JSON.parse(readFileSync(p, 'utf-8')) as KnownTrapsFile).traps;
        return trapsCache;
      } catch { /* fall through */ }
    }
  }
  trapsCache = [];
  return trapsCache;
}

export interface TrapMatch { trap: KnownTrap; matchedSymptoms: string[] }

export function matchTraps(errorText: string, traps: KnownTrap[]): TrapMatch[] {
  const lower = errorText.toLowerCase();
  const byId = traps.find((t) => t.id.toLowerCase() === lower.trim());
  if (byId) return [{ trap: byId, matchedSymptoms: [byId.id] }];
  const matches: TrapMatch[] = [];
  for (const trap of traps) {
    const matchedSymptoms = trap.symptoms.filter((s) => lower.includes(s.toLowerCase()));
    if (matchedSymptoms.length > 0) matches.push({ trap, matchedSymptoms });
  }
  // Most-matched-symptoms first — a trap matching 2 of its symptom strings
  // is a more specific hit than one matching only its most generic one.
  return matches.sort((a, b) => b.matchedSymptoms.length - a.matchedSymptoms.length);
}

export const knownTrapsSchema = z.array(z.object({ id: z.string(), title: z.string() }))
  .describe(`Known traps for this component. Pass one's id to ${P}_diagnose_error as error_text for its cause and fix.`);

export function trapsForComponent(component: string, traps: KnownTrap[] = loadTraps()): KnownTrap[] {
  return traps.filter((t) => t.components?.includes(component));
}

/** A "Known traps" markdown section for a component, or no lines when it has none. */
export function knownTrapLines(component: string, traps: KnownTrap[] = loadTraps()): string[] {
  const matched = trapsForComponent(component, traps);
  if (matched.length === 0) return [];
  return [
    `\n## Known traps\n`,
    ...matched.map((t) => `- **${t.title}** (\`${t.id}\`). ${t.fix}`),
    `\n_${P}_diagnose_error with a trap's id as error_text gives its cause._`,
  ];
}

// Pull a handful of distinctive tokens out of a raw error/stack trace for the
// doc-search fallback — searching the whole trace verbatim would mostly hit
// noise (file paths, line numbers, generic JS frames).
export function extractSearchTerms(errorText: string, limit: number): string {
  const words = errorText.match(/[A-Za-z_][A-Za-z0-9_]{3,}/g) ?? [];
  const stop = new Set(['Error', 'TypeError', 'ReferenceError', 'undefined', 'null', 'this', 'that', 'function', 'object', 'Object']);
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const w of words) {
    if (stop.has(w) || seen.has(w)) continue;
    seen.add(w);
    terms.push(w);
    if (terms.length >= limit) break;
  }
  return terms.join(' ');
}

function respond(structuredContent: Record<string, unknown>, markdownText: string) {
  return { content: [{ type: 'text' as const, text: markdownText }], structuredContent };
}

export function registerDiagnoseTools(server: McpServer, db: StarterDb): void {
  server.registerTool(`${P}_diagnose_error`, {
    title: 'Diagnose a ViroReact Error or Crash',
    description: `Matches a runtime error, exception or crash log against curated known traps — symptom, root cause and fix for issues that are easy to hit and hard to diagnose from the message alone, such as a native crash with no JS logs.

Falls back to a full-text search of the indexed docs/changelog when nothing in the curated list matches, so you still get something even for errors that aren't (yet) a documented trap.

This is a starting point, not a certainty: a match means the symptom text overlaps a known issue, not that it's confirmed to be the same root cause in your case — check the explanation against what you're actually seeing.

When nothing matches, the result lists every known trap; passing a trap's id as error_text returns that trap.

Args:
  - error_text: the error message, exception, or crash log to diagnose.`,
    inputSchema: z.object({
      error_text: z.string().min(1),
    }).strict(),
    outputSchema: z.object({
      matched: z.boolean(),
      traps: z.array(z.object({ id: z.string(), title: z.string(), matched_symptoms: z.array(z.string()) })),
      search_hits: z.array(searchHitSchema).optional().describe('Docs and changelog mentions, when no trap matched.'),
      known_traps: z.array(z.object({ id: z.string(), title: z.string() })).optional()
        .describe('Every known trap, when no trap matched. Pass one\'s id as error_text to get its cause and fix.'),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ error_text }) => {
    const traps = loadTraps();
    const matches = matchTraps(error_text, traps);

    if (matches.length > 0) {
      const lines: string[] = [`# ${matches.length} known trap${matches.length === 1 ? '' : 's'} matched\n`];
      for (const { trap, matchedSymptoms } of matches) {
        lines.push(`## ${trap.title}`);
        lines.push(`Matched: ${matchedSymptoms.map((s) => `"${s}"`).join(', ')}`);
        lines.push(`\n**What's happening:** ${trap.explanation}`);
        lines.push(`\n**Fix:** ${trap.fix}`);
        lines.push(`\n_Affects: ${trap.affects.join(', ')} · Source: ${trap.source}_\n`);
      }
      return respond({
        matched: true,
        traps: matches.map((m) => ({ id: m.trap.id, title: m.trap.title, matched_symptoms: m.matchedSymptoms })),
      }, lines.join('\n'));
    }

    // No curated trap — fall back to a doc/changelog search on distinctive
    // tokens pulled from the error text.
    const searchTerms = extractSearchTerms(error_text, 8);
    const hits = searchTerms ? db.search({ query: searchTerms, limit: 8 }) : [];
    const known_traps = traps.map((t) => ({ id: t.id, title: t.title }));
    const trapList = [
      `\nNo symptom text matched a known trap. If one of these fits, call ${P}_diagnose_error again with that trap's id as error_text to get its cause and fix.\n`,
      ...known_traps.map((t) => `- \`${t.id}\`: ${t.title}`),
    ].join('\n');

    if (hits.length === 0) {
      return respond(
        { matched: false, traps: [], search_hits: [], known_traps },
        `No known trap matched, and nothing relevant found in the indexed docs/changelog for: "${searchTerms || error_text.slice(0, 80)}".\n\nThis might be a new issue: ${P}_search / ${P}_get_docs can dig further, or ${P}_validate_scene if this came from a generated scene.\n${trapList}`,
      );
    }

    const lines: string[] = [
      `# No known trap matched — ${hits.length} related mention${hits.length === 1 ? '' : 's'} in docs/changelog\n`,
      `Searched for: ${searchTerms}\n`,
    ];
    for (const h of hits) {
      lines.push(`- **${h.path}:${h.line}** (${h.pkg}) — \`${h.text}\``);
    }
    lines.push(trapList);
    return respond({ matched: false, traps: [], search_hits: hits, known_traps }, lines.join('\n'));
  });
}
