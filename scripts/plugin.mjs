// Usage: node scripts/plugin.mjs check | chatgpt
//   check    the four hosts' manifests agree on name, version, description and server URL
//   chatgpt  runs check, then writes dist/plugins/<name>-<version>-chatgpt.zip for platform.openai.com/plugins
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const plugin = join(root, 'plugin');
const read = (path) => JSON.parse(readFileSync(join(root, path), 'utf8'));
const server = (config) => Object.values(config.mcpServers)[0];

const hosts = [
  { host: 'Claude', manifest: 'plugin/.claude-plugin/plugin.json', url: (m) => server(m).url },
  { host: 'Cursor', manifest: 'plugin/.cursor-plugin/plugin.json', url: () => server(read('plugin/.cursor-plugin/mcp.json')).url },
  { host: 'Antigravity', manifest: 'plugin/.antigravity-plugin/plugin.json', url: () => { const s = server(read('plugin/mcp_config.json')); return s.serverUrl ?? s.url; } },
  { host: 'ChatGPT', manifest: 'plugin/.openai-plugin/plugin.json', url: () => server(read('plugin/.openai-plugin/mcp.json')).url },
];

function check() {
  const problems = [];
  const rows = hosts.map(({ host, manifest, url }) => {
    const m = read(manifest);
    return { host, name: m.name, version: m.version, description: m.description, url: url(m) };
  });
  for (const key of ['name', 'version', 'description', 'url']) {
    const values = new Set(rows.map((r) => r[key]));
    if (values.size > 1) problems.push(`${key} differs: ${rows.map((r) => `${r.host}=${JSON.stringify(r[key])}`).join(', ')}`);
  }
  for (const market of ['.claude-plugin/marketplace.json', '.cursor-plugin/marketplace.json']) {
    const entry = read(market).plugins.find((p) => p.name === rows[0].name);
    if (!entry) problems.push(`${market} has no entry for ${rows[0].name}`);
    else if (entry.description !== rows[0].description) problems.push(`${market} description differs from the manifests`);
  }
  // The OpenAI manifest's paths are relative to the zip root, which is plugin/.
  const openai = read('plugin/.openai-plugin/plugin.json').extensions?.['com.openai'] ?? {};
  for (const path of [openai.onboardingSkill, openai.interface?.logo, openai.interface?.composerIcon].filter(Boolean)) {
    if (!existsSync(join(plugin, path))) problems.push(`plugin/.openai-plugin/plugin.json points at ${path}, which is not in plugin/`);
  }
  if (problems.length) {
    console.error(problems.map((p) => `- ${p}`).join('\n'));
    process.exit(1);
  }
  console.log(`Plugin manifests agree: ${rows[0].name} ${rows[0].version}`);
  return rows[0];
}

function chatgpt() {
  const { name, version } = check();
  const stage = mkdtempSync(join(tmpdir(), `${name}-`));
  try {
    const skip = (src) => !src.endsWith('.DS_Store');
    cpSync(join(plugin, '.openai-plugin/plugin.json'), join(stage, 'plugin.json'));
    cpSync(join(plugin, '.openai-plugin/mcp.json'), join(stage, 'mcp.json'));
    cpSync(join(plugin, 'skills'), join(stage, 'skills'), { recursive: true, filter: skip });
    cpSync(join(plugin, 'assets'), join(stage, 'assets'), { recursive: true, filter: skip });
    const out = join(root, 'dist/plugins');
    mkdirSync(out, { recursive: true });
    const zip = join(out, `${name}-${version}-chatgpt.zip`);
    rmSync(zip, { force: true });
    execFileSync('zip', ['-rqX', zip, 'plugin.json', 'mcp.json', 'skills', 'assets'], { cwd: stage, stdio: 'inherit' });
    console.log(`Wrote ${zip.slice(root.length + 1)}`);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

const command = process.argv[2];
if (command === 'check') check();
else if (command === 'chatgpt') chatgpt();
else {
  console.error('Usage: node scripts/plugin.mjs check | chatgpt');
  process.exit(1);
}
