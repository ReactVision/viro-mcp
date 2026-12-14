/**
 * structuredContent of get_file, get_docs, get_example and get_overview.
 */
import { describe, it, expect } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { FileRow, StarterDb } from '../src/db.js';
import { registerFileTools } from '../src/tools/files.js';
import { registerExamplesTools } from '../src/tools/examples.js';
import { registerIntelTools } from '../src/tools/intel.js';
import { referenceDocs } from '../src/tools/domain.js';
import { existsSync } from 'fs';
import { fileURLToPath } from 'url';

// vendor/examples is not committed: `npm run vendor:examples` writes it from a viro checkout.
const vendored = existsSync(fileURLToPath(new URL('../vendor/examples/kit/index.ts', import.meta.url)));

const BOX: FileRow = {
  id: 1, path: 'viro/components/ViroBox.tsx', pkg: 'components', language: 'typescript', size: 2048,
  source: 'line1\nline2\nline3\nline4', props_json: '[]', events_json: null,
};
const PORTAL: FileRow = {
  id: 2, path: 'showcase/ar-examples/ar-portal.tsx', pkg: 'examples', language: 'typescript', size: 100,
  source: 'export default function Portal() {}', props_json: null, events_json: null,
};
const README = { id: 7, name: 'README', path: 'viro/README.md', content: '# ViroReact' };

const db = {
  db: { prepare: () => ({ all: () => [{ pkg: 'components', n: 1, bytes: 2048 }] }) },
  getFile: (partial: string) =>
    partial === 'Viro' ? 'multiple' : [BOX, PORTAL].find(f => f.path.includes(partial)),
  listFiles: ({ pkg }: { pkg?: string }) => {
    const rows = [BOX, PORTAL].filter(f => !pkg || f.pkg === pkg)
      .map(({ id, path, pkg, language, size }) => ({ id, path, pkg, language, size }));
    return { total: rows.length, rows };
  },
  listDocs: () => [{ id: README.id, name: README.name, path: README.path }],
  getDoc: (name: string) => (name.toLowerCase() === 'readme' ? README : undefined),
  meta: () => ({ generated_at: '2026-11-01T00:00:00.000Z', project: 'ViroReact', file_count: 2, doc_count: 1 }),
} as unknown as StarterDb;

async function call(name: string, args: Record<string, unknown>) {
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  registerFileTools(server, db);
  registerExamplesTools(server, db);
  registerIntelTools(server, db);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientSide);
  // Caches each tool's output validator, so a key the schema lacks fails the call.
  await client.listTools();
  const result = await client.callTool({ name, arguments: args });
  await client.close();
  return result as { content: { text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };
}

describe('reactviro_get_file', () => {
  it('returns the whole file with its line range', async () => {
    const result = await call('reactviro_get_file', { path: 'ViroBox' });
    expect(result.structuredContent).toEqual({
      path: BOX.path, pkg: 'components', language: 'typescript', size: 2048,
      start_line: 1, end_line: 4, total_lines: 4, source: BOX.source,
    });
    expect(result.content[0]!.text).toBe(`// ${BOX.path}\n// pkg: components | language: typescript | 2 KB\n\n${BOX.source}`);
  });

  it('returns a slice', async () => {
    const result = await call('reactviro_get_file', { path: 'ViroBox', start_line: 2, end_line: 3 });
    expect(result.structuredContent).toMatchObject({ start_line: 2, end_line: 3, total_lines: 4, source: 'line2\nline3' });
    expect(result.content[0]!.text).toContain('// lines 2-3 of 4\n');
  });

  it.each([
    ['a missing file', { path: 'Nope' }],
    ['several matches', { path: 'Viro' }],
    ['an empty range', { path: 'ViroBox', start_line: 9 }],
  ])('answers %s with isError', async (_, args) => {
    const result = await call('reactviro_get_file', args);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
  });
});

describe('reactviro_get_docs', () => {
  it('lists the docs', async () => {
    const result = await call('reactviro_get_docs', { list: true });
    const docs = result.structuredContent!.docs as { name: string }[];
    expect(docs[0]).toEqual({ name: 'README', path: 'viro/README.md' });
    expect(docs.map(d => d.name)).toEqual(['README', ...referenceDocs().map(d => d.name)]);
  });

  it('returns a doc', async () => {
    const result = await call('reactviro_get_docs', { name: 'README' });
    expect(result.structuredContent).toEqual({ name: 'README', path: 'viro/README.md', content: '# ViroReact' });
  });

  it('answers an unknown doc with isError', async () => {
    const result = await call('reactviro_get_docs', { name: 'NO_SUCH_DOC_XYZ' });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
  });
});

describe('reactviro_get_example', () => {
  it('returns the source', async () => {
    const result = await call('reactviro_get_example', { name: 'ar-portal' });
    expect(result.structuredContent).toEqual({ name: 'ar-portal', path: PORTAL.path, size: 100, source: PORTAL.source, note: expect.stringContaining('feature demos and tests') });
  });

  it('answers an unknown example with isError', async () => {
    const result = await call('reactviro_get_example', { name: 'zzz' });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
  });
});

describe('reactviro_get_overview', () => {
  it('carries the counts, lists and report', async () => {
    const result = await call('reactviro_get_overview', {});
    const s = result.structuredContent!;
    expect(s).toMatchObject({
      generated_at: '2026-11-01T00:00:00.000Z',
      file_count: 2,
      doc_count: 1,
      packages: [{ pkg: 'components', files: 1, bytes: 2048 }],
    });
    expect((s.docs as unknown[])[0]).toEqual({ name: 'README', path: 'viro/README.md' });
    expect(s.report).toBe(result.content[0]!.text);
  });
});

describe('reactviro_list_examples tags', () => {
  const file = (id: number, name: string, source: string): FileRow =>
    ({ id, path: `showcase/ar-examples/${name}.tsx`, pkg: 'examples', language: 'typescript', size: source.length, source, props_json: null, events_json: null });
  const files = [
    file(11, 'tagged-physics', '<ViroARScene><ViroARPlaneSelector><ViroBox physicsBody={{ type: "Dynamic" }} /></ViroARPlaneSelector></ViroARScene>'),
    file(12, 'tagged-sparks', '<ViroARScene><ViroParticleEmitter /><ViroBox physicsBody={{ type: "Static" }} /></ViroARScene>'),
    file(13, 'tagged-vr', '<ViroScene><Viro3DObject source={m} /></ViroScene>'),
  ];
  const tagDb = {
    getFile: (partial: string) => files.find(f => f.path.includes(partial)),
    listFiles: () => ({ total: files.length, rows: files.map(({ id, path, pkg, language, size }) => ({ id, path, pkg, language, size })) }),
  } as unknown as StarterDb;

  it.skipIf(!vendored)('tags each example by the APIs it calls and filters by all the tags asked for', async () => {
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    registerExamplesTools(server, tagDb);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(clientSide);
    await client.listTools();
    const all = (await client.callTool({ name: 'reactviro_list_examples', arguments: {} })) as unknown as { structuredContent: { examples: { name: string; tags: string[] }[]; tag_counts: Record<string, number> } };
    const both = (await client.callTool({ name: 'reactviro_list_examples', arguments: { tags: ['ar', 'physics'] } })) as unknown as { structuredContent: { examples: { name: string }[] }; content: { text: string }[] };
    const refused = (await client.callTool({ name: 'reactviro_list_examples', arguments: { tags: ['lasers'] } })) as { isError?: boolean };
    const asString = (await client.callTool({ name: 'reactviro_list_examples', arguments: { tags: '["ar", "physics"]' } })) as unknown as { structuredContent: { examples: { name: string }[] } };
    const commaList = (await client.callTool({ name: 'reactviro_list_examples', arguments: { tags: 'vr' } })) as unknown as { structuredContent: { examples: { name: string }[] } };
    const badString = (await client.callTool({ name: 'reactviro_list_examples', arguments: { tags: 'lasers' } })) as { isError?: boolean };
    await client.close();
    // The templates and samples in vendor/examples are listed with the indexed examples.
    expect(all.structuredContent.examples.map((e) => `${e.name}: ${e.tags.join(' ')}`)).toEqual([
      'air-paint: sample ar',
      'game-round: sample ar particles animation game-loop',
      'gaze-dwell: sample ar game-loop',
      'grab-and-throw: sample ar physics',
      'hud-panel: template ar',
      'image-marker: template ar image-tracking animation',
      'list-menu: template ar',
      'measure: sample ar planes',
      'model-viewer: sample ar models animation',
      'placed-content: template ar planes',
      'portal: sample ar models portals media',
      'reticle-place: template ar hit-test models',
      'settings-panel: template ar',
      'shader-materials: sample ar shaders animation',
      'tagged-physics: ar planes physics',
      'tagged-sparks: ar physics particles',
      'tagged-vr: vr models',
      'tap-to-drop: template ar planes physics',
      'video-screen: template ar media',
      'vr-room: template vr models',
    ]);
    expect(all.structuredContent.tag_counts).toEqual({ template: 9, sample: 8, ar: 18, animation: 4, planes: 4, physics: 4, particles: 2, vr: 2, models: 5, media: 2, 'game-loop': 2, 'hit-test': 1, 'image-tracking': 1, portals: 1, shaders: 1 });
    expect(both.structuredContent.examples.map((e) => e.name)).toEqual(['grab-and-throw', 'tagged-physics', 'tagged-sparks', 'tap-to-drop']);
    expect(both.content[0]!.text).toContain('tagged ar and physics');
    expect(refused.isError).toBe(true);
    expect(asString.structuredContent.examples.map((e) => e.name)).toEqual(['grab-and-throw', 'tagged-physics', 'tagged-sparks', 'tap-to-drop']);
    expect(commaList.structuredContent.examples.map((e) => e.name)).toEqual(['tagged-vr', 'vr-room']);
    expect(badString.isError).toBe(true);
  });
});

describe('templates and samples in get_example', () => {
  it.skipIf(!vendored)('returns a template or sample whole, with the note to copy it as it is', async () => {
    const result = await call('reactviro_get_example', { name: 'Hud-Panel.tsx' });
    expect(result.structuredContent).toMatchObject({ name: 'hud-panel', path: 'examples/scenes/hud-panel.tsx' });
    expect(result.structuredContent!['source']).toContain('export function HudCard(');
    expect(result.structuredContent!['note']).toContain('copy it whole');
    expect(result.content[0]!.text.startsWith('// Template: hud-panel')).toBe(true);
    const sample = await call('reactviro_get_example', { name: 'examples/game-round' });
    expect(sample.content[0]!.text.startsWith('// Sample: game-round')).toBe(true);
  });

  it.skipIf(!vendored)('returns the ui kit alone by name, never with a template or sample, and never lists it as either', async () => {
    const template = await call('reactviro_get_example', { name: 'hud-panel' });
    expect(template.structuredContent!['ui_kit']).toBeUndefined();
    expect(template.structuredContent!['source']).toContain('from "@reactvision/react-viro"');
    for (const name of ['ui-kit', 'ViroUI', 'components/UI']) {
      const kit = await call('reactviro_get_example', { name });
      expect(kit.structuredContent).toMatchObject({ name: 'ui-kit', path: 'components/UI' });
      expect(kit.structuredContent!['source']).toContain('export function ViroUIText(');
      expect(kit.content[0]!.text).toContain('// ── components/UI/components/ViroUIButton.tsx ──');
    }
    for (const tag of ['template', 'sample']) {
      const listed = await call('reactviro_list_examples', { tags: [tag] });
      expect((listed.structuredContent!['examples'] as { name: string }[]).map((e) => e.name)).not.toContain('ui-kit');
    }
  });
});

describe('reactviro_list_examples and get_example leave out the regression repros', () => {
  const file = (id: number, name: string): FileRow =>
    ({ id, path: `showcase/ar-examples/${name}.tsx`, pkg: 'examples', language: 'typescript', size: 20, source: '<ViroARScene />', props_json: null, events_json: null });
  const files = [file(21, 'teardown-repro'), file(22, 'teardown-demo'), file(23, 'vps-lite-test')];
  const db = {
    getFile: (partial: string) => files.find(f => f.path.includes(partial)),
    listFiles: () => ({ total: files.length, rows: files.map(({ id, path, pkg, language, size }) => ({ id, path, pkg, language, size })) }),
  } as unknown as StarterDb;

  it('neither lists nor returns them, nor suggests them', async () => {
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    registerExamplesTools(server, db);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(clientSide);
    await client.listTools();
    const listed = (await client.callTool({ name: 'reactviro_list_examples', arguments: { search: 'te' } })) as unknown as { structuredContent: { examples: { name: string }[] } };
    const repro = (await client.callTool({ name: 'reactviro_get_example', arguments: { name: 'vps-lite-test' } })) as { isError?: boolean; content: { text: string }[] };
    const demo = (await client.callTool({ name: 'reactviro_get_example', arguments: { name: 'teardown-demo' } })) as { isError?: boolean };
    await client.close();
    const names = listed.structuredContent.examples.map((e) => e.name);
    expect(names).toContain('teardown-demo');
    expect(names).not.toContain('teardown-repro');
    expect(names).not.toContain('vps-lite-test');
    expect(repro.isError).toBe(true);
    expect(repro.content[0]!.text).not.toContain('vps-lite-test,');
    expect(demo.isError).toBeFalsy();
  });
});
