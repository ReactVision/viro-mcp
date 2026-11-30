/**
 * src/db.ts search over a small knowledge DB built like the indexer's.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb, planQuery, type StarterDb } from '../src/db.js';

const FILES = [
  {
    path: 'viro/components/ViroBox.tsx', pkg: 'components',
    source: 'export class ViroBox {\n  physicsBody?: ViroPhysicsBody;\n  onCollision?: () => void;\n}',
  },
  {
    path: 'showcase/ar-examples/ar-physics-demo.tsx', pkg: 'examples',
    source: 'const a = 1;\n<ViroSphere physicsBody={{ type: "Dynamic" }} />\n<ViroBox physicsBody={body} onCollision={hit} />\n',
  },
  {
    path: 'showcase/ar-examples/plane-detection.tsx', pkg: 'examples',
    source: 'onAnchorFound={(a) => selectorRef.current?.handleAnchorFound(a)}\n<ViroARPlaneSelector ref={selectorRef}>',
  },
];

let dir: string;
let db: StarterDb;

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'db-search-'));
  const file = path.join(dir, 'kb.db');
  const w = new Database(file);
  w.pragma('journal_mode = WAL');
  w.exec(`
    CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, pkg TEXT NOT NULL, language TEXT NOT NULL,
      size INTEGER NOT NULL, source TEXT NOT NULL, props_json TEXT, events_json TEXT);
    CREATE VIRTUAL TABLE files_fts USING fts5(path, source, content='files', content_rowid='id', tokenize='porter unicode61');
    CREATE TABLE docs (id INTEGER PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL, content TEXT NOT NULL);
    CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  const insFile = w.prepare(`INSERT INTO files (path, pkg, language, size, source) VALUES (?, ?, 'typescript', ?, ?)`);
  const insFts = w.prepare(`INSERT INTO files_fts (rowid, path, source) VALUES (?, ?, ?)`);
  for (const f of FILES) {
    const info = insFile.run(f.path, f.pkg, f.source.length, f.source);
    insFts.run(info.lastInsertRowid, f.path, f.source);
  }
  w.close();
  db = openDb(file);
});

afterAll(() => {
  db?.db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('planQuery', () => {
  it('splits plain words and quotes each for MATCH', () => {
    const plan = planQuery('physicsBody onCollision')!;
    expect(plan.terms).toEqual(['physicsbody', 'oncollision']);
    expect(plan.matches).toEqual(['"physicsbody" AND "oncollision"', '"physicsbody" OR "oncollision"']);
  });

  it.each(['onCollision', '\\bViroBox\\b', 'physics.*onCollision', 'a|b c'])('keeps %s as one regex', (q) => {
    const plan = planQuery(q)!;
    expect(plan.terms).toBeNull();
    expect(plan.matches).toEqual([q]);
  });
});

describe('search', () => {
  it('finds lines for several words, lines holding both first', () => {
    const hits = db.search({ query: 'physicsBody onCollision', limit: 10 });
    expect(hits.length).toBeGreaterThan(1);
    expect(hits[0]!.text).toContain('physicsBody');
    expect(hits[0]!.text).toContain('onCollision');
  });

  it('falls back to any word when no file holds all of them', () => {
    const hits = db.search({ query: 'handleAnchorFound nonexistentword', limit: 10 });
    expect(hits.map((h) => h.path)).toEqual(['showcase/ar-examples/plane-detection.tsx']);
  });

  it('matches a word inside a longer token, which FTS does not', () => {
    const hits = db.search({ query: 'Collision Anchor', limit: 10 });
    expect(hits.length).toBeGreaterThan(0);
  });

  it('does not raise on words FTS would reject as barewords', () => {
    expect(() => db.search({ query: 'ar-physics-demo onCollision:', limit: 10 })).not.toThrow();
  });

  it('keeps a \\b regex exact', () => {
    const hits = db.search({ query: '\\bViroBox\\b', pkg: 'examples', limit: 10 });
    expect(hits.map((h) => h.line)).toEqual([3]);
  });

  it('applies pkg to several words', () => {
    const hits = db.search({ query: 'physicsBody onCollision', pkg: 'components', limit: 10 });
    expect(new Set(hits.map((h) => h.pkg))).toEqual(new Set(['components']));
  });

  it('gives the same lines from the hybrid search with no vectors', async () => {
    const q = { query: 'physicsBody onCollision', limit: 10 };
    expect(await db.searchFilesHybrid(q)).toEqual(db.search(q));
  });
});
