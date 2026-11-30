/**
 * reactviro-mcp-server — SQLite connection + query helpers
 * Generic implementation copied from mcp-starter.
 */

import Database from 'better-sqlite3';
import { existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { config } from '../config.js';
import { embed } from './embed.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
// src/db.ts runs from src/ under tsx and from dist/src/ once built, so the
// repo root is one or two levels up.
const ROOT = [join(__dirname, '..'), join(__dirname, '..', '..')]
  .find((dir) => existsSync(join(dir, 'package.json'))) ?? join(__dirname, '..', '..');
export const KB_DIR = join(ROOT, 'knowledge');
export const DB_PATH = join(KB_DIR, config.dbName);

type B = Record<string, string | number | null>;

export interface FileRowMeta {
  id: number;
  path: string;
  pkg: string;
  language: string;
  size: number;
}

export interface FileRow extends FileRowMeta {
  source:      string;
  props_json:  string | null;
  events_json: string | null;
}

/** Lightweight row for AST-aware queries (avoids loading full source). */
export interface ApiRow {
  path:        string;
  pkg:         string;
  props_json:  string | null;
  events_json: string | null;
}

export interface DocRow {
  id: number;
  name: string;
  path: string;
  content: string;
}

export interface SearchHit {
  path: string;
  pkg: string;
  language: string;
  line: number;
  text: string;
}

export interface StarterDb {
  db: Database.Database;
  listFiles(opts: { pkg?: string; language?: string; path?: string; limit: number; offset: number }): { total: number; rows: FileRowMeta[] };
  getFile(partial: string): FileRow | undefined | 'multiple';
  search(opts: { query: string; pkg?: string; language?: string; limit: number }): SearchHit[];
  /**
   * Hybrid search: FTS5 candidates fused with query-embedding cosine similarity
   * via Reciprocal Rank Fusion. Falls back to the sync FTS `search` when there
   * are no vectors or the embed call throws. Same output shape as `search`.
   */
  searchFilesHybrid(opts: { query: string; pkg?: string; language?: string; limit: number }): Promise<SearchHit[]>;
  getDoc(name: string): DocRow | undefined;
  listDocs(): Pick<DocRow, 'id' | 'name' | 'path'>[];
  meta(): { generated_at: string; project: string; file_count: number; doc_count: number };
  /** Returns AST-extracted props/events for every component file that has them. */
  listApi(opts?: { pkg?: string }): ApiRow[];
}

// ── Vector helpers ─────────────────────────────────────────────────────────────

/** Turns a BLOB (Buffer) from the DB into a Float32Array (own aligned copy). */
function blobToVec(buf: Buffer): Float32Array {
  // slice() yields a fresh ArrayBuffer at offset 0, so alignment is guaranteed.
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return new Float32Array(ab);
}

/** Cosine similarity between two vectors of equal length. */
function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * A query with whitespace and no regex metacharacters is a list of words: any
 * one of them matches a line, and lines matching more of them rank first.
 * Anything else stays one regex, which the `\b...\b` callers rely on.
 */
export interface QueryPlan {
  regex: RegExp;
  /** Lowercased words, or null for a single regex. */
  terms: string[] | null;
  /** FTS5 MATCH expressions to try in order: all words, then any word. */
  matches: string[];
}

export function planQuery(query: string): QueryPlan | null {
  const trimmed = query.trim();
  if (/\s/.test(trimmed) && !/[\\^$.|?*+()[\]{}]/.test(trimmed)) {
    const terms = [...new Set(trimmed.split(/\s+/).map(t => t.toLowerCase()))];
    // Quoted, because FTS5 rejects barewords holding characters such as - : /
    const quoted = terms.map(t => `"${t.replace(/"/g, '""')}"`);
    return {
      regex: new RegExp(terms.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'i'),
      terms,
      matches: [quoted.join(' AND '), quoted.join(' OR ')],
    };
  }
  try { return { regex: new RegExp(query, 'i'), terms: null, matches: [query] }; } catch { return null; }
}

const MAX_RANKED_LINES = 2000;

export function openDb(path: string = DB_PATH): StarterDb {
  const db = new Database(path, { readonly: true });
  db.pragma('journal_mode = WAL');

  const stmtCount = db.prepare<[B], { n: number }>(`
    SELECT COUNT(*) AS n FROM files WHERE 1=1
      AND (@pkg      IS NULL OR pkg      = @pkg)
      AND (@language IS NULL OR language = @language)
      AND (@path     IS NULL OR LOWER(path) LIKE '%' || LOWER(@path) || '%')
  `);

  const stmtList = db.prepare<[B], FileRowMeta>(`
    SELECT id, path, pkg, language, size FROM files WHERE 1=1
      AND (@pkg      IS NULL OR pkg      = @pkg)
      AND (@language IS NULL OR language = @language)
      AND (@path     IS NULL OR LOWER(path) LIKE '%' || LOWER(@path) || '%')
    ORDER BY path LIMIT @limit OFFSET @offset
  `);

  const stmtExact   = db.prepare<[string], FileRow>(`SELECT * FROM files WHERE path = ?`);
  const stmtPartial = db.prepare<[string], FileRow>(`SELECT * FROM files WHERE LOWER(path) LIKE '%' || LOWER(?) || '%' ORDER BY path`);
  const stmtSource  = db.prepare<[number], { source: string }>(`SELECT source FROM files WHERE id = ?`);

  const stmtFts = db.prepare<[B], { id: number; path: string; pkg: string; language: string; rank: number }>(`
    SELECT f.id, f.path, f.pkg, f.language, fts.rank
    FROM files_fts fts JOIN files f ON f.id = fts.rowid
    WHERE files_fts MATCH @query
      AND (@pkg      IS NULL OR f.pkg      = @pkg)
      AND (@language IS NULL OR f.language = @language)
    ORDER BY fts.rank LIMIT @limit
  `);

  const stmtGetDoc  = db.prepare<[string, string], DocRow>(`SELECT * FROM docs WHERE LOWER(name) = LOWER(?) OR LOWER(name) LIKE '%' || LOWER(?) || '%' LIMIT 1`);
  const stmtListDoc = db.prepare<[], Pick<DocRow, 'id' | 'name' | 'path'>>(`SELECT id, name, path FROM docs ORDER BY name`);
  const stmtMeta    = db.prepare<[], { key: string; value: string }>(`SELECT key, value FROM metadata`);

  const stmtApi    = db.prepare<[B], ApiRow>(`
    SELECT path, pkg, props_json, events_json FROM files
    WHERE (props_json IS NOT NULL OR events_json IS NOT NULL)
      AND (@pkg IS NULL OR pkg = @pkg)
    ORDER BY path
  `);

  const stmtFileMeta = db.prepare<[number], { id: number; path: string; pkg: string; language: string }>(
    `SELECT id, path, pkg, language FROM files WHERE id = ?`,
  );

  // File vectors loaded once into memory (lazy). null = not loaded yet.
  let fileVecs: Map<number, Float32Array> | null = null;

  function tableExists(name: string): boolean {
    return !!db
      .prepare<[string], { name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
      .get(name);
  }

  function getFileVecs(): Map<number, Float32Array> {
    if (fileVecs !== null) return fileVecs;
    const map = new Map<number, Float32Array>();
    // Guarded via sqlite_master so this works when file_vec is absent (no key
    // set at index time). Empty map → hybrid search falls back to pure FTS.
    if (tableExists('file_vec')) {
      const rows = db
        .prepare<[], { id: number; embedding: Buffer }>(`SELECT id, embedding FROM file_vec`)
        .all();
      for (const row of rows) {
        if (row.embedding) map.set(row.id, blobToVec(row.embedding));
      }
    }
    fileVecs = map;
    return map;
  }

  type FileRef = { id: number; path: string; pkg: string; language: string };

  function lineHits(rows: FileRef[], regex: RegExp, limit: number): SearchHit[] {
    const hits: SearchHit[] = [];
    for (const row of rows) {
      if (hits.length >= limit) break;
      const src = stmtSource.get(row.id);
      if (!src) continue;
      const lines = src.source.split('\n');
      for (let i = 0; i < lines.length && hits.length < limit; i++) {
        if (regex.test(lines[i]!)) {
          hits.push({ path: row.path, pkg: row.pkg, language: row.language, line: i + 1, text: lines[i]!.trim() });
        }
      }
    }
    return hits;
  }

  // Every matching line of every row, best first: more distinct terms, then the row's order.
  function rankedLineHits(rows: FileRef[], plan: QueryPlan & { terms: string[] }, limit: number): SearchHit[] {
    const found: { hit: SearchHit; score: number; order: number }[] = [];
    for (const row of rows) {
      if (found.length >= MAX_RANKED_LINES) break;
      const src = stmtSource.get(row.id);
      if (!src) continue;
      const lines = src.source.split('\n');
      for (let i = 0; i < lines.length && found.length < MAX_RANKED_LINES; i++) {
        const line = lines[i]!;
        if (!plan.regex.test(line)) continue;
        const lower = line.toLowerCase();
        const score = plan.terms.filter(t => lower.includes(t)).length;
        found.push({ hit: { path: row.path, pkg: row.pkg, language: row.language, line: i + 1, text: line.trim() }, score, order: found.length });
      }
    }
    found.sort((a, b) => b.score - a.score || a.order - b.order);
    return found.slice(0, limit).map(f => f.hit);
  }

  function ftsRows(match: string, pkg: string | undefined, language: string | undefined, limit: number) {
    try { return stmtFts.all({ query: match, pkg: pkg ?? null, language: language ?? null, limit }); } catch { return []; }
  }

  function poolRows(pkg: string | undefined, language: string | undefined): FileRef[] {
    return stmtList.all({ pkg: pkg ?? null, language: language ?? null, path: null, limit: 99999, offset: 0 });
  }

  // Tries all words, then any word, then every file, until one gives line hits.
  // FTS can match a file whose lines never hold the word: the porter tokenizer stems it.
  function searchTerms(plan: QueryPlan & { terms: string[] }, pkg: string | undefined, language: string | undefined, limit: number): SearchHit[] {
    for (const match of plan.matches) {
      const rows = ftsRows(match, pkg, language, limit * 5);
      if (rows.length === 0) continue;
      const hits = rankedLineHits(rows, plan, limit);
      if (hits.length > 0) return hits;
    }
    return rankedLineHits(poolRows(pkg, language), plan, limit);
  }

  return {
    db,

    listFiles({ pkg, language, path, limit, offset }) {
      const p: B = { pkg: pkg ?? null, language: language ?? null, path: path ?? null, limit, offset };
      const { n } = stmtCount.get(p)!;
      return { total: n, rows: stmtList.all(p) };
    },

    getFile(partial) {
      const exact = stmtExact.get(partial);
      if (exact) return exact;
      const matches = stmtPartial.all(partial);
      if (matches.length === 0) return undefined;
      if (matches.length === 1) return matches[0];
      return 'multiple';
    },

    search({ query, pkg, language, limit }) {
      const plan = planQuery(query);
      if (!plan) return [];
      if (plan.terms) return searchTerms({ ...plan, terms: plan.terms }, pkg, language, limit);

      const rows = ftsRows(query, pkg, language, limit * 5);
      if (rows.length > 0) return lineHits(rows, plan.regex, limit);
      return lineHits(poolRows(pkg, language), plan.regex, limit);
    },

    async searchFilesHybrid({ query, pkg, language, limit }) {
      const vecs = getFileVecs();
      // No vectors → pure FTS (never worse than today).
      if (vecs.size === 0) return this.search({ query, pkg, language, limit });

      // A valid line regex is required to turn candidate files into line hits,
      // exactly as the sync FTS path does. Bail to FTS on an invalid pattern.
      const plan = planQuery(query);
      if (!plan) return this.search({ query, pkg, language, limit });

      // (a) FTS candidate files, in rank order (top ~30). A MATCH syntax error gives none, leaving the vectors.
      let ftsIds: number[] = [];
      for (const match of plan.matches) {
        ftsIds = ftsRows(match, pkg, language, 30).map(r => r.id);
        if (ftsIds.length > 0) break;
      }

      // (b) Query vector. If the gateway fails → pure FTS.
      let qVec: Float32Array;
      try {
        qVec = await embed(query);
      } catch {
        return this.search({ query, pkg, language, limit });
      }

      // pkg/language filter applied to the vector set.
      let allowed: Set<number> | null = null;
      if (pkg || language) {
        const ids = db
          .prepare<B, { id: number }>(
            `SELECT id FROM files WHERE 1=1
               AND (@pkg      IS NULL OR pkg      = @pkg)
               AND (@language IS NULL OR language = @language)`,
          )
          .all({ pkg: pkg ?? null, language: language ?? null })
          .map(r => r.id);
        allowed = new Set(ids);
      }

      // (c) Cosine similarity against every vector, top ~30.
      const scored: { id: number; score: number }[] = [];
      for (const [id, vec] of vecs) {
        if (allowed && !allowed.has(id)) continue;
        scored.push({ id, score: cosine(qVec, vec) });
      }
      scored.sort((a, b) => b.score - a.score);
      const vecIds = scored.slice(0, 30).map(s => s.id);

      // (d) Reciprocal Rank Fusion (k=60).
      const K = 60;
      const rrf = new Map<number, number>();
      ftsIds.forEach((id, rank) => rrf.set(id, (rrf.get(id) ?? 0) + 1 / (K + rank)));
      vecIds.forEach((id, rank) => rrf.set(id, (rrf.get(id) ?? 0) + 1 / (K + rank)));

      // Order the fused candidate files, then materialize their line hits. The
      // pool is widened past `limit` because not every file yields a line hit.
      const fusedIds = [...rrf.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit * 5).map(e => e[0]);
      if (fusedIds.length === 0) return this.search({ query, pkg, language, limit });

      const rows = fusedIds
        .map(id => stmtFileMeta.get(id))
        .filter((r): r is FileRef => !!r);

      if (!plan.terms) return lineHits(rows, plan.regex, limit);
      const hits = rankedLineHits(rows, { ...plan, terms: plan.terms }, limit);
      return hits.length > 0 ? hits : this.search({ query, pkg, language, limit });
    },

    getDoc(name) {
      const q = name.replace(/\.md$/i, '');
      return stmtGetDoc.get(q, q);
    },

    listDocs() { return stmtListDoc.all(); },

    meta() {
      const m: Record<string, string> = {};
      for (const { key, value } of stmtMeta.all()) m[key] = value;
      return { generated_at: m['generated_at'] ?? '', project: m['project'] ?? '',
        file_count: Number(m['file_count'] ?? 0), doc_count: Number(m['doc_count'] ?? 0) };
    },

    listApi({ pkg } = {}) {
      return stmtApi.all({ pkg: pkg ?? null });
    },
  };
}
