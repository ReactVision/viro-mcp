import { describe, expect, it } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { StarterDb } from '../src/db.js';
import { registerComponentTools } from '../src/tools/components.js';

const prop = (name: string) => ({ name, type: 'any', optional: true });
const row = (name: string, props: string[], events: string[] = []) => ({
  path: `ViroWorkspace/viro/components/${name}.tsx`,
  props_json: JSON.stringify(props.map(prop)),
  events_json: JSON.stringify(events.map((e) => ({ name: e, signature: '() => void' }))),
});
const view = ['style', 'testID'];
const node = ['position', 'rotation', 'scale', 'materials', ...view];
const rows = [
  row('ViroNode', node, ['onClick']),
  row('ViroBox', [...node, 'width', 'height'], ['onClick']),
  row('ViroText', [...node, 'text'], ['onClick']),
  row('ViroSound', ['source', 'paused', ...view], ['onFinish']),
  row('ViroARSceneNavigator', ['initialScene', ...view]),
  row('ViroText.web', ['text', 'children']),
];
const meta: Record<string, unknown> = {
  type_aliases: {
    ViroMaterial: { kind: 'object', members: { diffuseColor: 'any', roughness: 'any' } },
    ViroRegisterableAnimation: { kind: 'object', members: { duration: 'number', properties: '{ positionX?: number; opacity?: number; }' } },
  },
};
const db = {
  db: { prepare: () => ({ get: (key: string) => (key in meta ? { value: JSON.stringify(meta[key]) } : undefined) }) },
  listApi: () => rows,
  listFiles: () => ({ total: rows.length, rows: rows.map((r, i) => ({ id: i, path: r.path, pkg: 'components', language: 'typescript', size: 1 })) }),
} as unknown as StarterDb;

describe('reactviro_list_components with props', () => {
  it("gives each component's own props, ViroNode's and the view's once, and the material and animation keys", async () => {
    let handler: ((a: unknown) => Promise<{ content: { text: string }[]; structuredContent: Record<string, any> }>) | undefined;
    registerComponentTools({ registerTool: (n: string, _c: unknown, h: typeof handler) => { if (n.endsWith('_list_components')) handler = h; } } as unknown as McpServer, db);
    const r = await handler!({ props: true, limit: 200, offset: 0 });
    const items = Object.fromEntries(r.structuredContent.items.map((i: { name: string }) => [i.name, i]));
    expect(items['ViroBox']).toMatchObject({ props: ['width', 'height'], events: [], node: true, view: true });
    expect(items['ViroSound']).toMatchObject({ props: ['source', 'paused'], events: ['onFinish'], node: false, view: true });
    expect(items['ViroText.web']).not.toHaveProperty('props');
    expect(r.structuredContent.shared).toEqual({ node_props: ['position', 'rotation', 'scale', 'materials'], node_events: ['onClick'], view_props: ['style', 'testID'], view_events: [] });
    expect(r.structuredContent).toMatchObject({ material_keys: ['diffuseColor', 'roughness', 'transparencyMode', 'shaderUniforms'], animation_keys: ['duration', 'properties'], animated_properties: ['positionX', 'opacity'] });
    const text = r.content[0]!.text;
    expect(text).toContain('- ViroBox (+ node, view): width, height');
    expect(text).not.toContain('ViroText.web');
    expect(text).toContain("## (+ node): ViroNode's props and events\nposition, rotation, scale, materials; events: onClick");
  });

  it('lists names only without it', async () => {
    let handler: ((a: unknown) => Promise<{ structuredContent: Record<string, any> }>) | undefined;
    registerComponentTools({ registerTool: (n: string, _c: unknown, h: typeof handler) => { if (n.endsWith('_list_components')) handler = h; } } as unknown as McpServer, db);
    const r = await handler!({ limit: 200, offset: 0 });
    expect(r.structuredContent).not.toHaveProperty('shared');
    expect(r.structuredContent.items[0]).not.toHaveProperty('props');
  });
});

describe('new parameters from a client with an older tool list', () => {
  it('takes props sent as a string, and still advertises a boolean', async () => {
    const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    registerComponentTools(server, db);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(clientSide);
    const { tools } = await client.listTools();
    const schema = tools.find((t) => t.name === 'reactviro_list_components')!.inputSchema as { properties: Record<string, unknown> };
    const asString = (await client.callTool({ name: 'reactviro_list_components', arguments: { props: 'true' } })) as { isError?: boolean; structuredContent?: Record<string, unknown> };
    const off = (await client.callTool({ name: 'reactviro_list_components', arguments: { props: 'false' } })) as { structuredContent?: Record<string, unknown> };
    await client.close();
    expect(JSON.stringify(schema.properties['props'])).toContain('boolean');
    expect(asString.isError).toBeFalsy();
    expect(asString.structuredContent).toHaveProperty('shared');
    expect(off.structuredContent).not.toHaveProperty('shared');
  });
});
