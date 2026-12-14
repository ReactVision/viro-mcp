/**
 * components.ts — Tools specific to the ReactViro component API.
 *
 * Builds on top of the generic db.listFiles/getFile from the starter:
 * adds category classification, name normalization (e.g. "Box" → "ViroBox"),
 * and the cross-platform support matrix.
 *
 * Tools:
 *   - reactviro_list_components
 *   - reactviro_get_component
 *   - reactviro_get_platform_matrix
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { readFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { config } from '../../config.js';
import type { StarterDb, FileRowMeta } from '../db.js';
import { knownTrapLines, knownTrapsSchema, trapsForComponent } from './diagnose.js';
import { unknownArgument } from './shared.js';
import { buildComponentIndex, moduleApiKeys } from './scene.js';

const P = config.toolPrefix;

// ─── Category classification ─────────────────────────────────────────────────

/**
 * Maps a component filename prefix to a human-readable category.
 * Order matters: longer/more-specific prefixes should come first.
 */
const CATEGORY_PREFIXES: ReadonlyArray<readonly [string, string]> = [
  ['ViroAR',          'AR'],
  ['Viro360',         'Panoramic / 360°'],
  ['ViroAmbient',     'Lighting'],
  ['ViroDirectional', 'Lighting'],
  ['ViroOmni',        'Lighting'],
  ['ViroSpot',        'Lighting'],
  ['ViroLighting',    'Lighting'],
  ['Viro3D',          '3D Objects'],
  ['ViroBox',         'Geometry'],
  ['ViroSphere',      'Geometry'],
  ['ViroQuad',        'Geometry'],
  ['ViroPolygon',     'Geometry'],
  ['ViroPolyline',    'Geometry'],
  ['ViroCylinder',    'Geometry'],
  ['ViroGeometry',    'Geometry'],
  ['ViroSurface',     'Geometry'],
  ['ViroParticle',    'Effects'],
  ['ViroPortal',      'Portal'],
  ['ViroSound',       'Audio'],
  ['ViroSpatial',     'Audio'],
  ['ViroMaterial',    'Materials'],
  ['ViroAnimation',   'Animation'],
  ['ViroAnimated',    'Animation'],
  ['ViroText',        'UI'],
  ['ViroFlex',        'UI'],
  ['ViroButton',      'UI'],
  ['ViroSpinner',     'UI'],
  ['ViroImage',       'Media'],
  ['ViroVideo',       'Media'],
  ['ViroScene',       'Navigation'],
  ['ViroVR',          'Navigation'],
  ['ViroCamera',      'Camera'],
  ['ViroOrbit',       'Camera'],
  ['ViroController',  'Input'],
  ['ViroSkyBox',      'Environment'],
  ['ViroNode',        'Transform'],
  ['Studio',          'Studio'],
];

function getCategory(componentName: string): string {
  for (const [prefix, cat] of CATEGORY_PREFIXES) {
    if (componentName.startsWith(prefix)) return cat;
  }
  return 'Other';
}

/** Returns true when a filename (without extension) looks like a public component. */
function isComponentFile(basename: string): boolean {
  return basename.startsWith('Viro') || basename.startsWith('Studio');
}

function baseNameNoExt(path: string): string {
  const last = path.split('/').pop() ?? path;
  return last.replace(/\.(tsx|ts|jsx|js)$/i, '');
}

// ─── Platform matrix loader ──────────────────────────────────────────────────

interface PlatformMatrix {
  platforms: string[];
  platform_labels: Record<string, string>;
  features: {
    feature: string;
    support: Record<string, boolean>;
    notes: string;
  }[];
}

let matrixCache: PlatformMatrix | null = null;
function loadPlatformMatrix(): PlatformMatrix | null {
  if (matrixCache) return matrixCache;
  const __dirname = dirname(fileURLToPath(import.meta.url));
  // From dist/src/tools/components.js, go up three to project root.
  const candidates = [
    join(__dirname, '..', '..', '..', 'data', 'platform-matrix.json'),
    join(__dirname, '..', '..', 'data', 'platform-matrix.json'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) {
      try {
        matrixCache = JSON.parse(readFileSync(p, 'utf-8')) as PlatformMatrix;
        return matrixCache;
      } catch (e) {
        console.warn(`Failed to parse ${p}:`, e);
      }
    }
  }
  return null;
}

// ─── Tool registration ───────────────────────────────────────────────────────

// A prop most components take (the React Native view props) is listed once.
const VIEW_MIN_COMPONENTS = 0.4;
// A component with at least this share of ViroNode's own props is marked as taking all of them.
const NODE_COVERAGE = 0.8;

/**
 * Each component's prop and event names, without the React Native view props most of them take and,
 * for a component built like ViroNode, without ViroNode's: both listed once.
 */
function apiDigest(db: StarterDb, names: string[]) {
  const index = buildComponentIndex(db);
  const apis = [...index.entries()].filter(([n]) => !n.endsWith('.web')).map(([, a]) => a);
  // A navigator is a React Native view and no scene node, so what it shares with most components is the view's.
  const view = index.get('ViroARSceneNavigator');
  const common = (pick: (a: (typeof apis)[number]) => { name: string }[]) => {
    const n = new Map<string, number>();
    for (const a of apis) for (const p of new Set(pick(a).map(x => x.name))) n.set(p, (n.get(p) ?? 0) + 1);
    const onView = new Set(view ? pick(view).map(x => x.name) : []);
    return new Set([...n].filter(([k, c]) => c >= apis.length * VIEW_MIN_COMPONENTS && onView.has(k)).map(([k]) => k));
  };
  const viewProps = common(a => a.props);
  const viewEvents = common(a => a.events);
  const node = index.get('ViroNode');
  const nodeProps = (node?.props ?? []).map(p => p.name).filter(p => !viewProps.has(p));
  const nodeEvents = (node?.events ?? []).map(e => e.name).filter(e => !viewEvents.has(e));
  const items = new Map<string, { props: string[]; events: string[]; node: boolean; view: boolean; not_node?: string[] }>();
  for (const name of names) {
    const api = name.endsWith('.web') ? undefined : index.get(name);
    if (!api) continue;
    const props = [...new Set(api.props.map(p => p.name))];
    const events = [...new Set(api.events.map(e => e.name))];
    const isNode = nodeProps.length > 0 && nodeProps.filter(p => props.includes(p)).length >= nodeProps.length * NODE_COVERAGE
      && nodeEvents.every(e => events.includes(e));
    const isView = [...viewProps].some(p => props.includes(p));
    items.set(name, {
      props: props.filter(p => !viewProps.has(p) && !(isNode && nodeProps.includes(p))),
      events: events.filter(e => !viewEvents.has(e) && !(isNode && nodeEvents.includes(e))),
      node: isNode,
      view: isView,
      ...(isNode && nodeProps.some(p => !props.includes(p)) ? { not_node: nodeProps.filter(p => !props.includes(p)) } : {}),
    });
  }
  const keys = moduleApiKeys(db);
  return {
    items,
    shared: { node_props: nodeProps, node_events: nodeEvents, view_props: [...viewProps].sort(), view_events: [...viewEvents].sort() },
    modules: { material_keys: keys.material, animation_keys: keys.animation, animated_properties: keys.animated },
  };
}

export function registerComponentTools(server: McpServer, db: StarterDb): void {

  // ── list_components ──────────────────────────────────────────────────────
  server.registerTool(`${P}_list_components`, {
    title: 'List ViroReact Components',
    description: `Lists all ViroReact public components, grouped by semantic category.

Categories: AR, Geometry, Lighting, Materials, Animation, Effects, Portal,
Media, Audio, UI, Navigation, Camera, Input, Environment, Transform, Studio,
Panoramic / 360°, 3D Objects, Other.

Args:
  - category (string, optional): Filter to one category (case-insensitive).
  - limit (number): Max results (default 200).
  - offset (number): Pagination offset.

  - props (boolean, optional): Also give each component's prop and event names (ViroNode's, which
    most components take, and React Native's view props listed once), and the keys ViroMaterials and
    ViroAnimations take: the whole API by name in one result. Types and defaults are in
    ${P}_get_component_props.

Returns: component names + category + relative file path. Use
${P}_get_component to read the source.`,
    inputSchema: z.object({
      category:        z.string().optional(),
      limit:           z.number().int().min(1).max(500).default(200),
      offset:          z.number().int().min(0).default(0),
      // A client that keeps the tool list from before this parameter existed sends it as a string.
      props:           z.union([z.boolean(), z.enum(['true', 'false']).transform(v => v === 'true')]).optional(),
    }).strict(),
    outputSchema: z.object({
      total:       z.number(),
      count:       z.number(),
      offset:      z.number(),
      has_more:    z.boolean(),
      next_offset: z.number().optional(),
      items:       z.array(z.object({
        name: z.string(), category: z.string(), file: z.string(),
        props: z.array(z.string()).optional().describe('With `props`: its own props, without the shared ones it takes.'),
        events: z.array(z.string()).optional(),
        node: z.boolean().optional().describe("With `props`: it also takes ViroNode's props and events (`shared.node_props`, `shared.node_events`)."),
        view: z.boolean().optional().describe("With `props`: it also takes React Native's view props (`shared.view_props`, `shared.view_events`)."),
        not_node: z.array(z.string()).optional().describe("ViroNode's props this component does not take, when `node` is true."),
      })),
      shared: z.object({ node_props: z.array(z.string()), node_events: z.array(z.string()), view_props: z.array(z.string()), view_events: z.array(z.string()) }).optional(),
      material_keys: z.array(z.string()).optional().describe('What a ViroMaterials.createMaterials material takes.'),
      animation_keys: z.array(z.string()).optional().describe('What a ViroAnimations.registerAnimations animation takes.'),
      animated_properties: z.array(z.string()).optional().describe("What an animation's `properties` can change."),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ category, limit, offset, props }) => {
    // Pull all component-pkg files, then filter to Viro*/Studio*
    const { rows } = db.listFiles({ pkg: 'components', limit: 5000, offset: 0 });
    const components = rows
      .filter(r => r.path.endsWith('.tsx') || r.path.endsWith('.ts'))
      .map(r => ({
        name: baseNameNoExt(r.path),
        category: '',
        file: r.path,
      }))
      .filter(c => isComponentFile(c.name))
      .map(c => ({ ...c, category: getCategory(c.name) }));

    components.sort((a, b) => a.name.localeCompare(b.name));

    const filtered = category
      ? components.filter(c => c.category.toLowerCase() === category.toLowerCase())
      : components;

    const total = filtered.length;
    const slice = filtered.slice(offset, offset + limit);
    const has_more = total > offset + slice.length;

    const digest = props ? apiDigest(db, slice.map(c => c.name)) : null;
    const items = digest ? slice.map(c => ({ ...c, ...digest.items.get(c.name) })) : slice;
    const payload = {
      total, count: slice.length, offset, has_more,
      ...(has_more ? { next_offset: offset + slice.length } : {}),
      items,
      ...(digest ? { shared: digest.shared, ...digest.modules } : {}),
    };

    const byCategory: Record<string, string[]> = {};
    for (const c of slice) (byCategory[c.category] ??= []).push(c.name);

    const lines: string[] = [`# ViroReact Components: ${total} total${category ? ` (${category})` : ''}\n`];
    for (const [cat, names] of Object.entries(byCategory).sort()) {
      lines.push(`## ${cat} (${names.length})`);
      if (digest) {
        for (const n of names) {
          const d = digest.items.get(n);
          // The web renderer's own files; its extra props are in get_component_props.
          if (!d) { if (!n.endsWith('.web')) lines.push(`- ${n}`); continue; }
          const also = [d.node ? 'node' : '', d.view ? 'view' : ''].filter(Boolean);
          const own = d.props.length ? d.props.join(', ') : 'no props of its own';
          const except = d.not_node ? `; not ${d.not_node.join(', ')}` : '';
          lines.push(`- ${n}${also.length ? ` (+ ${also.join(', ')}${except})` : ''}: ${own}${d.events.length ? `; events: ${d.events.join(', ')}` : ''}`);
        }
      } else {
        lines.push(names.join(', '));
      }
      lines.push('');
    }
    if (digest) {
      lines.push(
        `## (+ node): ViroNode's props and events`, `${digest.shared.node_props.join(', ')}; events: ${digest.shared.node_events.join(', ')}`, '',
        `## (+ view): React Native's view props`, `${digest.shared.view_props.join(', ')}; events: ${digest.shared.view_events.join(', ')}`, '',
      );
      if (digest.modules.material_keys.length) lines.push(`## ViroMaterials.createMaterials keys`, digest.modules.material_keys.join(', '), '');
      if (digest.modules.animation_keys.length) {
        lines.push(`## ViroAnimations.registerAnimations keys`, digest.modules.animation_keys.join(', '));
        if (digest.modules.animated_properties.length) lines.push(`properties: ${digest.modules.animated_properties.join(', ')}`);
        lines.push('');
      }
      lines.push(`_Types, defaults and descriptions: ${P}_get_component_props._`);
    }
    if (has_more) lines.push(`_Showing ${slice.length} of ${total}. Use offset=${offset + slice.length} for more._`);
    lines.push(`\n_Use ${P}_get_component to read the source of one component._`);
    return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: payload };
  });

  // ── get_component ────────────────────────────────────────────────────────
  server.registerTool(`${P}_get_component`, {
    title: 'Get ViroReact Component Source',
    description: `Returns the full TypeScript source of a ViroReact component.

Name matching is case-insensitive and accepts:
  - exact: "ViroBox", "ViroARScene"
  - without Viro prefix: "Box" → finds "ViroBox"
  - with extension: "ViroBox.tsx"

Args:
  - name: Component name (e.g. "ViroBox", "Box", "ARScene")

Returns: full source with category + file path metadata.`,
    inputSchema: z.object({
      name: z.string().min(1),
    }).strict(),
    outputSchema: z.object({
      name:     z.string(),
      category: z.string(),
      path:     z.string(),
      size:     z.number().describe('Bytes.'),
      source:   z.string(),
      known_traps: knownTrapsSchema.optional(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ name }) => {
    const cleaned = name.replace(/\.(tsx|ts|jsx|js)$/i, '').trim();
    const lower = cleaned.toLowerCase();
    const withPrefix = lower.startsWith('viro') || lower.startsWith('studio')
      ? cleaned
      : `Viro${cleaned}`;
    const candidateNames = Array.from(new Set([cleaned, withPrefix]));

    // Walk all component files and find exact basename matches first.
    const { rows } = db.listFiles({ pkg: 'components', limit: 5000, offset: 0 });
    const componentRows: { row: FileRowMeta; basename: string }[] = rows
      .filter(r => r.path.endsWith('.tsx') || r.path.endsWith('.ts'))
      .map(r => ({ row: r, basename: baseNameNoExt(r.path) }))
      .filter(c => isComponentFile(c.basename));

    let match: FileRowMeta | null = null;
    for (const candidate of candidateNames) {
      const exact = componentRows.find(c => c.basename.toLowerCase() === candidate.toLowerCase());
      if (exact) { match = exact.row; break; }
    }
    if (!match) {
      // Substring fallback
      const fuzzy = componentRows.filter(c =>
        candidateNames.some(cand => c.basename.toLowerCase().includes(cand.toLowerCase()))
      );
      if (fuzzy.length === 1) match = fuzzy[0]!.row;
      else if (fuzzy.length > 1) {
        const list = fuzzy.slice(0, 12).map(f => `  - ${f.basename}`).join('\n');
        return { content: [{ type: 'text', text: `Multiple component matches for "${name}":\n${list}\n\nBe more specific.` }], isError: true };
      }
    }

    if (!match) {
      const suggestions = componentRows
        .map(c => c.basename)
        .filter(b => b.toLowerCase().includes(cleaned.toLowerCase().slice(0, 3)))
        .slice(0, 8);
      return {
        content: [{ type: 'text', text: `Component "${name}" not found.${suggestions.length ? `\n\nDid you mean: ${suggestions.join(', ')}` : ''}\n\nUse ${P}_list_components to see the full catalog.` }],
        isError: true,
      };
    }

    const file = db.getFile(match.path);
    if (!file || file === 'multiple') {
      return { content: [{ type: 'text', text: `Could not read ${match.path}.` }], isError: true };
    }

    const componentName = baseNameNoExt(file.path);
    const category = getCategory(componentName);
    const header = `// ${componentName} (${category})\n// ${file.path}  (${Math.round(file.size / 1024)} KB)\n\n`;
    const traps = trapsForComponent(componentName);
    const trapText = traps.length ? `\n${knownTrapLines(componentName).join('\n')}` : '';
    return {
      content: [{ type: 'text', text: header + file.source + trapText }],
      structuredContent: {
        name: componentName, category, path: file.path, size: file.size, source: file.source,
        ...(traps.length ? { known_traps: traps.map((t) => ({ id: t.id, title: t.title })) } : {}),
      },
    };
  });

  // ── get_platform_matrix ──────────────────────────────────────────────────
  server.registerTool(`${P}_get_platform_matrix`, {
    title: 'ViroReact Platform Compatibility Matrix',
    description: `Returns the curated platform-support matrix for ViroReact features across iOS (ARKit), Android (ARCore), Meta Quest (OpenXR), and Apple visionOS.

Args:
  - platform (optional): Filter to one of "ios" | "android" | "quest" | "visionos". Omit to see the full matrix.`,
    inputSchema: z.object({
      platform:        z.enum(['ios', 'android', 'quest', 'visionos']).optional(),
      // `features` and a plural `platforms` were the observed guesses. Neither
      // is a rename: there is no per-feature filter, and `platform` is single.
    }, { error: unknownArgument(`Unknown argument. ${P}_get_platform_matrix takes only an optional \`platform\` (one of ios, android, quest, visionos). It has no per-feature or per-component filter: omit \`platform\` to get every feature row on every platform. To check the components a scene uses, call ${P}_validate_scene with the scene as \`tsx\`.`) }).strict(),
    outputSchema: z.object({
      platforms: z.array(z.string()),
      features:  z.array(
        z.object({ feature: z.string(), notes: z.string() })
          .catchall(z.boolean())
          .describe('One key per platform in `platforms`: true where the feature is supported.'),
      ),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ platform }) => {
    const matrix = loadPlatformMatrix();
    if (!matrix) {
      return { content: [{ type: 'text', text: 'Platform matrix not found. Expected data/platform-matrix.json.' }], isError: true };
    }

    const platforms = platform ? [platform] : matrix.platforms;
    const features = matrix.features.map(f => ({
      feature: f.feature,
      ...Object.fromEntries(platforms.map(p => [p, !!f.support[p]])),
      notes: f.notes,
    }));

    const lines: string[] = [`# ViroReact Platform Compatibility\n`];

    if (platforms.length > 1) {
      lines.push(`| Feature | ${platforms.map(p => matrix.platform_labels[p] ?? p).join(' | ')} | Notes |`);
      lines.push(`|---------|${platforms.map(() => ':---:').join('|')}|-------|`);
      for (const f of matrix.features) {
        const cells = platforms.map(p => f.support[p] ? '✅' : '❌').join(' | ');
        lines.push(`| ${f.feature} | ${cells} | ${f.notes} |`);
      }
    } else {
      const p = platforms[0]!;
      lines.push(`## ${matrix.platform_labels[p] ?? p}\n`);
      const supported   = matrix.features.filter(f => f.support[p]);
      const unsupported = matrix.features.filter(f => !f.support[p]);
      lines.push('### ✅ Supported');
      for (const f of supported)   lines.push(`- **${f.feature}**${f.notes ? `: ${f.notes}` : ''}`);
      lines.push('\n### ❌ Not supported');
      for (const f of unsupported) lines.push(`- ${f.feature}`);
    }

    return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: { platforms, features } };
  });
}
