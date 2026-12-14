/**
 * examples.ts — Tools for the showcase ar-examples corpus.
 *
 * The indexer puts these files under pkg='examples'. This module exposes
 * them via dedicated tools so agents can find how an API is used without
 * resorting to raw search.
 *
 * Tools:
 *   - reactviro_list_examples
 *   - reactviro_get_example
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { config } from '../../config.js';
import type { StarterDb } from '../db.js';

const P = config.toolPrefix;
// Also in structuredContent: some clients hand the model only that.
const EXAMPLES_NOTE = 'These are feature demos and tests: copy their API use, not their look. For a whole scene, start from a template or sample.';
const GUIDE_NOTE = 'A template or sample is a whole scene in viro\'s house style (https://github.com/ReactVision/viro/blob/main/examples/scenes/STYLE.md): copy it whole, its look included, and change the content. The files a "Copy from list_assets:" line names come from the hosted server\'s free asset pack; without it, the project supplies its own at those paths. A template shows one capability, a small base to build a scene on; a sample is a finished experience. Its card, text, buttons and lights are viro\'s UI kit (ViroUICard, ViroUIText, ViroUIButton, ViroUILightRig and the rest), imported from @reactvision/react-viro with the scene\'s other Viro components, so there is no kit file to copy.';
const KIT_NOTE = 'The source of viro\'s UI kit, for reading its props: do not copy it. Its card, panel, title, text, buttons, icons, toggle, slider, dropdown, progress bar, row and light rig components (ViroUICard, ViroUIText, ...) and the ViroUI object (sizes, THEME, ORDER, roundedRect, circle, ring, flat, lit, hit, surface, sky) are imported from @reactvision/react-viro; a ViroUICard with no height stacks its children and grows to fit. ViroUIPressable gives a scene\'s own control the kit\'s press dip.';

// Regression repros in the showcase folder: they demonstrate a bug, not an API.
const NOT_EXAMPLES = new Set(['teardown-repro', 'vps-lite-test']);
const exampleRows = (db: StarterDb) =>
  db.listFiles({ pkg: 'examples', limit: 5000, offset: 0 }).rows.filter(r => !NOT_EXAMPLES.has(baseNameNoExt(r.path)));

interface GuideExample { name: string; path: string; size: number; source: string }

/** The templates and samples in vendor/examples and the kit's folder in vendor/examples/kit, copied from viro, read once: from dist/src/tools or from src/tools under tsx. */
let guideCache: { examples: GuideExample[]; kit: GuideExample | null } | null = null;
function readGuideExamples(): { examples: GuideExample[]; kit: GuideExample | null } {
  if (guideCache) return guideCache;
  const here = dirname(fileURLToPath(import.meta.url));
  const dir = [join(here, '..', '..', '..', 'vendor', 'examples'), join(here, '..', '..', 'vendor', 'examples')].find(d => existsSync(d));
  const read = (file: string, path: string, name = baseNameNoExt(file)): GuideExample => {
    const source = readFileSync(join(dir!, file), 'utf8');
    return { name, path, size: Buffer.byteLength(source), source };
  };
  guideCache = {
    examples: dir ? readdirSync(dir).filter(f => f.endsWith('.tsx')).sort().map(f => read(f, `examples/scenes/${f}`)) : [],
    kit: dir && existsSync(join(dir, 'kit', 'index.ts')) ? readKit(join(dir, 'kit')) : null,
  };
  return guideCache;
}
// The kit's files as one text, index first, each under its path in viro.
function readKit(dir: string): GuideExample {
  const files = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter(f => /\.tsx?$/.test(f)).map(f => f.split(sep).join('/'));
  files.sort((a, b) => (a === 'index.ts' ? -1 : b === 'index.ts' ? 1 : a.localeCompare(b)));
  const source = files.map(f => `// ── components/UI/${f} ──\n\n${readFileSync(join(dir, f), 'utf8')}`).join('\n');
  return { name: 'ui-kit', path: 'components/UI', size: Buffer.byteLength(source), source };
}
const guideExamples = (): GuideExample[] => readGuideExamples().examples;
// Templates show one capability, a small base to build on; every other file in vendor/examples is a sample, a finished experience.
const TEMPLATES = new Set(['hud-panel', 'image-marker', 'list-menu', 'placed-content', 'reticle-place', 'settings-panel', 'tap-to-drop', 'video-screen', 'vr-room']);
const kindOf = (e: GuideExample): 'template' | 'sample' => (TEMPLATES.has(e.name) ? 'template' : 'sample');
const namesOf = (kind: 'template' | 'sample'): string[] => guideExamples().filter(e => kindOf(e) === kind).map(e => e.name);

// Read from each example's source: what it shows, by the APIs it calls.
const EXAMPLE_TAGS = {
  ar: /\bViroARScene\b/,
  vr: /<ViroScene\b|Viro3DSceneNavigator|ViroVRSceneNavigator/,
  quest: /ViroXRSceneNavigator|<ViroController\b/,
  visionos: /\bViroVisionOSModule\b/,
  studio: /\bStudioSceneNavigator\b|<Studio[A-Z]/,
  planes: /\bViroARPlane(?:Selector)?\b/,
  'hit-test': /performARHitTest|ViroARHitTestResult|onCameraARHitTest/,
  'image-tracking': /ViroARImageMarker|ViroARTrackingTargets/,
  models: /<Viro3DObject\b/,
  physics: /\bphysicsBody\b/,
  particles: /<ViroParticleEmitter\b/,
  shaders: /\bshaderModifiers\b|\bmaterialUniforms\b/,
  portals: /<ViroPortal(?:Scene)?\b/,
  media: /<Viro(?:Video|360Video|Sound|SpatialSound|SoundField|360Image)\b|\bViroMaterialVideo\b/,
  animation: /\bViroAnimations\b|\banimation=\{/,
  'game-loop': /\bViroGameLoop\b|\buseGameLoop\b/,
  'cloud-anchors': /CloudAnchor/,
  geospatial: /[Gg]eospatial/,
  vps: /\bViroVPS/,
  colocation: /[Cc]olocation|\bViroReplication/,
  // Not a material's ambientOcclusionTexture, which every PBR texture set has.
  depth: /\bocclusion|(?<!ambient)Occlusion|[Dd]epthMesh|getDepthMap/,
  recording: /startVideoRecording|startRecording|takeScreenshot/,
} as const;
type ExampleTag = keyof typeof EXAMPLE_TAGS | 'template' | 'sample';
const TAG_NAMES = ['template', 'sample', ...Object.keys(EXAMPLE_TAGS)] as [ExampleTag, ...ExampleTag[]];
const tagCache = new Map<string, ExampleTag[]>();

function tagsOf(db: StarterDb, path: string, guide?: GuideExample): ExampleTag[] {
  const cached = tagCache.get(path);
  if (cached) return cached;
  const file = guide ? null : db.getFile(path);
  const source = guide?.source ?? (file && file !== 'multiple' ? file.source : '');
  const tags: ExampleTag[] = [...(guide ? [kindOf(guide)] : []), ...(Object.keys(EXAMPLE_TAGS) as (keyof typeof EXAMPLE_TAGS)[]).filter(t => EXAMPLE_TAGS[t].test(source))];
  tagCache.set(path, tags);
  return tags;
}

function baseNameNoExt(path: string): string {
  const last = path.split('/').pop() ?? path;
  return last.replace(/\.(tsx|ts|jsx|js)$/i, '');
}

export function registerExamplesTools(server: McpServer, db: StarterDb): void {
  const templates = namesOf('template');
  const samples = namesOf('sample');

  // ── list_examples ─────────────────────────────────────────────────────────
  server.registerTool(`${P}_list_examples`, {
    title: 'List ViroReact Example Scenes',
    description: `Lists the example scenes from the @reactvision/showcase repo (ar-examples). Each is a feature demo or device test that shows one API on its own, not a finished scene: copy how it calls the API, not its look or structure.

Examples cover plane detection, image tracking, custom shaders, particles, portals, depth/LiDAR collision, hand tracking, and more. Of these, ${templates.length} are scene templates, tagged "template" (${templates.join(', ')}), and ${samples.length} are samples, tagged "sample" (${samples.join(', ')}): whole scenes in viro's house style, to copy whole, look included. A template shows one capability, a small base to build a scene on; a sample is a finished experience.

Args:
  - search (optional): Substring filter on the example name.
  - tags (optional): Only the examples with all of these tags, read from the APIs each one calls: ${TAG_NAMES.join(', ')}. Every example in the result lists its tags.
  - component (optional): Only the examples that use this component (e.g. "ViroParticleEmitter", "ParticleEmitter"), most occurrences first, with the lines where it appears. For "show me how X is used".`,
    inputSchema: z.object({
      search:          z.string().optional(),
      // A client that keeps the tool list from before this parameter existed sends it as a string.
      tags:            z.union([
        z.array(z.enum(TAG_NAMES)).max(5),
        z.string().transform((v, ctx) => {
          let list: unknown;
          try { list = JSON.parse(v); } catch { list = v.split(',').map(t => t.trim()).filter(Boolean); }
          const parsed = z.array(z.enum(TAG_NAMES)).max(5).safeParse(typeof list === 'string' ? [list] : list);
          if (!parsed.success) { ctx.addIssue({ code: 'custom', message: `tags must be some of: ${TAG_NAMES.join(', ')}` }); return z.NEVER; }
          return parsed.data;
        }),
      ]).optional(),
      component:       z.string().min(1).optional(),
    }).strict(),
    outputSchema: z.object({
      total:     z.number(),
      component: z.string().optional(),
      examples:  z.array(z.object({
        name:  z.string(),
        path:  z.string(),
        size:  z.number().describe('Bytes.'),
        tags:  z.array(z.string()),
        lines: z.array(z.object({ line: z.number(), text: z.string() })).optional(),
      })),
      tag_counts: z.record(z.string(), z.number()).describe('How many of the listed examples have each tag.'),
      note: z.string(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ search, tags, component }) => {
    const rows = exampleRows(db);
    const examples: { name: string; path: string; size: number; tags: ExampleTag[]; lines?: { line: number; text: string }[] }[] = [
      ...guideExamples().map(r => ({ name: r.name, path: r.path, size: r.size, tags: tagsOf(db, r.path, r) })),
      ...rows
        .filter(r => r.path.endsWith('.tsx') || r.path.endsWith('.ts'))
        .map(r => ({ name: baseNameNoExt(r.path), path: r.path, size: r.size, tags: tagsOf(db, r.path) })),
    ];

    let filtered = examples.filter(e => (!search || e.name.toLowerCase().includes(search.toLowerCase()))
      && (tags ?? []).every(t => e.tags.includes(t)));
    filtered.sort((a, b) => a.name.localeCompare(b.name));

    let usedComponent: string | undefined;
    if (component) {
      const cleaned = component.replace(/\.(tsx|ts)$/i, '').trim();
      const lower = cleaned.toLowerCase();
      usedComponent = lower.startsWith('viro') || lower.startsWith('studio') ? cleaned : `Viro${cleaned}`;
      // Either form, at a word boundary.
      const escaped = [cleaned, usedComponent]
        .map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('|');
      const hits = db.search({ query: `\\b(?:${escaped})\\b`, pkg: 'examples', limit: 300 });
      const byPath: Record<string, { line: number; text: string }[]> = {};
      for (const h of hits) (byPath[h.path] ??= []).push({ line: h.line, text: h.text });
      const re = new RegExp(`\\b(?:${escaped})\\b`);
      for (const r of guideExamples()) {
        r.source.split('\n').forEach((text, i) => { if (re.test(text)) (byPath[r.path] ??= []).push({ line: i + 1, text: text.trim() }); });
      }
      filtered = filtered
        .filter(e => byPath[e.path])
        .map(e => ({ ...e, lines: byPath[e.path]! }))
        .sort((a, b) => b.lines.length - a.lines.length);
    }

    const tagCounts: Record<string, number> = {};
    for (const e of filtered) for (const t of e.tags) tagCounts[t] = (tagCounts[t] ?? 0) + 1;
    const note = filtered.some(e => e.tags.includes('template') || e.tags.includes('sample')) ? `${EXAMPLES_NOTE} ${GUIDE_NOTE}` : EXAMPLES_NOTE;
    const structuredContent = { total: filtered.length, ...(usedComponent ? { component: usedComponent } : {}), examples: filtered, tag_counts: tagCounts, note };

    const scope = `${search ? ` matching "${search}"` : ''}${tags?.length ? ` tagged ${tags.join(' and ')}` : ''}${usedComponent ? ` using \`${usedComponent}\`` : ''}`;
    if (filtered.length === 0) {
      return { content: [{ type: 'text', text: `No examples found${scope}.` }], structuredContent };
    }

    const lines: string[] = [`# ViroReact Examples: ${filtered.length}${scope}\n`];
    for (const e of filtered) {
      const kb = e.size > 1024 ? `${Math.round(e.size / 1024)} KB` : `${e.size} B`;
      lines.push(`- **${e.name}**: \`${e.path}\` · ${kb}${e.tags.length ? ` · ${e.tags.join(', ')}` : ''}`);
      for (const ln of (e.lines ?? []).slice(0, 3)) lines.push(`  - L${ln.line}: \`${ln.text.slice(0, 160)}\``);
    }
    lines.push(`\n_Use ${P}_get_example to read the source. ${note}_`);
    return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent };
  });

  // ── get_example ───────────────────────────────────────────────────────────
  server.registerTool(`${P}_get_example`, {
    title: 'Get ViroReact Example Source',
    description: `Returns the full TypeScript/TSX source of an example scene: a feature demo or test, so copy its API use, not its look. A template (${templates.map(n => `"${n}"`).join(', ')}) or sample (${samples.map(n => `"${n}"`).join(', ')}) is the exception: a whole scene in viro's house style, so copy it whole. "ui-kit" returns the source of viro's UI kit (ViroUICard, ViroUIText, ViroUIButton, ...), which they import from @reactvision/react-viro.

Args:
  - name: Example name (e.g. "plane-detection", "custom-shaders", "ar-portal", "particle-effects", "depth-mesh-collision"). Case-insensitive; extension optional.`,
    inputSchema: z.object({
      name: z.string().min(1),
    }).strict(),
    outputSchema: z.object({
      name:   z.string(),
      path:   z.string(),
      size:   z.number().describe('Bytes.'),
      source: z.string(),
      note: z.string(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ name }) => {
    const cleaned = name.replace(/\.(tsx|ts|jsx|js)$/i, '').trim();
    const wanted = cleaned.toLowerCase().replace(/^(examples\/scenes|examples|ui-kit)\//, '').replace(/^(viroui|components\/ui)$/, 'ui-kit');
    const { kit } = readGuideExamples();
    if (kit && wanted === kit.name) {
      return {
        content: [{ type: 'text', text: `// ${kit.path}\n// ${KIT_NOTE}\n\n${kit.source}` }],
        structuredContent: { name: kit.name, path: kit.path, size: kit.size, source: kit.source, note: KIT_NOTE },
      };
    }
    const guide = guideExamples().find(r => r.name.toLowerCase() === wanted);
    if (guide) {
      return {
        content: [{ type: 'text', text: `// ${kindOf(guide) === 'template' ? 'Template' : 'Sample'}: ${guide.name}\n// ${guide.path}\n// ${GUIDE_NOTE}\n\n${guide.source}` }],
        structuredContent: { name: guide.name, path: guide.path, size: guide.size, source: guide.source, note: GUIDE_NOTE },
      };
    }

    const rows = exampleRows(db);
    const candidates = rows.filter(r => {
      const b = baseNameNoExt(r.path).toLowerCase();
      return b === cleaned.toLowerCase() || b.includes(cleaned.toLowerCase());
    });

    if (candidates.length === 0) {
      const all = rows.map(r => baseNameNoExt(r.path));
      const suggestions = all.filter(b => b.toLowerCase().includes(cleaned.toLowerCase().slice(0, 3))).slice(0, 6);
      return {
        content: [{ type: 'text', text: `Example "${name}" not found.${suggestions.length ? `\n\nDid you mean: ${suggestions.join(', ')}` : ''}\n\nUse ${P}_list_examples to see the catalog.` }],
        isError: true,
      };
    }

    // Prefer exact basename
    const exact = candidates.find(c => baseNameNoExt(c.path).toLowerCase() === cleaned.toLowerCase());
    const pick = exact ?? candidates[0]!;

    if (candidates.length > 1 && !exact) {
      const list = candidates.slice(0, 8).map(c => `  - ${baseNameNoExt(c.path)}`).join('\n');
      return { content: [{ type: 'text', text: `Multiple matches for "${name}":\n${list}\n\nBe more specific (use exact basename).` }], isError: true };
    }

    const file = db.getFile(pick.path);
    if (!file || file === 'multiple') return { content: [{ type: 'text', text: `Could not read ${pick.path}.` }], isError: true };

    const header = `// Example: ${baseNameNoExt(file.path)}\n// ${file.path}  (${Math.round(file.size / 1024)} KB)\n// ${EXAMPLES_NOTE}\n\n`;
    return {
      content: [{ type: 'text', text: header + file.source }],
      structuredContent: { name: baseNameNoExt(file.path), path: file.path, size: file.size, source: file.source, note: EXAMPLES_NOTE },
    };
  });

}
