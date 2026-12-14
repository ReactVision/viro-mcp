/**
 * The class doc comment and known traps in get_component_props and get_component.
 */
import { describe, expect, it } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { FileRow, StarterDb } from '../src/db.js';
import { componentDocComment, formatComponentDoc, registerApiTools } from '../src/tools/api.js';
import { registerComponentTools } from '../src/tools/components.js';

const RULE = ' * ─────────────────────────────────────────────';
const behaviour = Array.from({ length: 30 }, (_, i) => ` * ${i + 1}. Behaviour line ${i + 1}.`);
const SELECTOR_SOURCE = [
  "import React from 'react';",
  '/** Props doc that is not the class doc. */',
  'type Props = { alignment?: string };',
  '',
  '/**',
  ' * ViroARPlaneSelector',
  ' *',
  ' * Detects AR planes and places your content on the plane the user selects.',
  ' *',
  RULE,
  ' * REQUIRED WIRING  (breaking change)',
  RULE,
  ' * Forward the parent scene anchor events to it via a ref:',
  ' *',
  ' *   ```tsx',
  ' *   onAnchorFound={(a) => selectorRef.current?.handleAnchorFound(a)}',
  ' *   ```',
  ' *',
  RULE,
  ' * BEHAVIOUR',
  RULE,
  ...behaviour,
  ' */',
  'export class ViroARPlaneSelector extends React.Component<Props> {}',
].join('\n');

const SELECTOR: FileRow = {
  id: 1, path: 'viro/components/AR/ViroARPlaneSelector.tsx', pkg: 'components', language: 'typescript',
  size: SELECTOR_SOURCE.length, source: SELECTOR_SOURCE,
  props_json: JSON.stringify([{ name: 'alignment', type: 'string', optional: true }]), events_json: null,
};

const db = {
  listApi: () => [SELECTOR],
  listFiles: () => ({ total: 1, rows: [SELECTOR] }),
  getFile: (p: string) => (SELECTOR.path.includes(p) ? SELECTOR : undefined),
} as unknown as StarterDb;

async function call(name: string, args: Record<string, unknown>) {
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  registerApiTools(server, db);
  registerComponentTools(server, db);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientSide);
  await client.listTools();
  const result = await client.callTool({ name, arguments: args });
  await client.close();
  return result as { content: { text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };
}

describe('componentDocComment', () => {
  it('takes the comment right before the class, not an earlier one', () => {
    const doc = componentDocComment(SELECTOR_SOURCE, 'ViroARPlaneSelector')!;
    expect(doc.startsWith('Detects AR planes')).toBe(true);
    expect(doc).not.toContain('Props doc');
  });

  it('answers null when code sits between the comment and the declaration', () => {
    expect(componentDocComment('/** Doc. */\nconst x = 1;\nexport class ViroBox {}', 'ViroBox')).toBeNull();
    expect(componentDocComment('export function ViroBox() {}', 'ViroBox')).toBeNull();
  });
});

describe('formatComponentDoc', () => {
  it('keeps the REQUIRED block whole and caps the rest', () => {
    const text = formatComponentDoc(componentDocComment(SELECTOR_SOURCE, 'ViroARPlaneSelector')!);
    expect(text).toContain('REQUIRED WIRING');
    expect(text).toContain('  ```tsx\n  onAnchorFound={(a) => selectorRef.current?.handleAnchorFound(a)}\n  ```');
    expect(text).not.toContain('─');
    expect(text).not.toContain('Behaviour line 30.');
    expect(text).toContain('reactviro_get_component');
  });
});

describe('reactviro_get_component_props', () => {
  it('shows the doc comment above the props and the known traps after them', async () => {
    const { content, structuredContent } = await call('reactviro_get_component_props', { name: 'ViroARPlaneSelector' });
    const text = content[0]!.text;
    expect(text.indexOf('REQUIRED WIRING')).toBeLessThan(text.indexOf('| Prop |'));
    expect(text.indexOf('## Known traps')).toBeGreaterThan(text.indexOf('| Prop |'));
    expect(structuredContent?.doc).toContain('handleAnchorFound');
    expect(structuredContent?.known_traps).toEqual([
      { id: 'ar-plane-selector-needs-anchor-event-wiring', title: expect.any(String) },
    ]);
  });
});

describe('reactviro_get_component', () => {
  it('appends the known traps to the source', async () => {
    const { content, structuredContent } = await call('reactviro_get_component', { name: 'ViroARPlaneSelector' });
    expect(content[0]!.text).toContain('`ar-plane-selector-needs-anchor-event-wiring`');
    expect(structuredContent?.known_traps).toHaveLength(1);
    expect(structuredContent?.source).toContain('handleAnchorFound');
  });
});
