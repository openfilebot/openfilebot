/**
 * Arkiv entity storage for DSH — ctx.arkiv + arkiv_create_entity / arkiv_query tools.
 * Filecoin Onchain Cloud is Synapse; Arkiv is the entity chain (Rabdi testnet).
 * This ports the reference services/arkiv_sync.py (ArkivSyncConfig, create_entity) to DSH's
 * isolated-bundles-coupled-at-seams model: TypeScript/Node v22/Cordis, gated credentials.
 *
 * This harness is Haven-specific: every write is validated against the Haven
 * application protocol (ARKIV_FORMAT v2.3.0 — see ./haven.ts) BEFORE signing.
 * Attributes arrive as a plain Record<string, unknown> like the reference, and
 * are normalized to the reference `str|int` wire (full/generic groups) or the
 * spec's tagged SDK values (drip groups) before the ledger keys them, so
 * retries with differently-cased hex still hit the same ledger entry.
 *
 * @module dsh-arkiv
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import { defineTool } from '@deepseek-ai/dsh-tools';
// Type-only: the read-back hook contract (runtime access to the guard stays
// optional via `ctx.reflect.get`, so this plugin mounts cleanly unguarded).
import type { CheckContext, CheckDecision } from 'dsh-exactly-once';
import { ArkivBackend } from './arkiv.ts';
import { normalizeHavenWhere, validateHavenWrite } from './haven.ts';
import type { ArkivEntityRecord } from './types.ts';

export type { ArkivEntityRecord } from './types.ts';
export { classifyArkivError } from './arkiv.ts';
export {
  CHAIN_VARIANT_TO_EIP155,
  HAVEN_BTL_FULL_S,
  HAVEN_BTL_PART_S,
  HAVEN_BTL_SERIES_S,
  HAVEN_CONTENT_TYPE,
  HAVEN_FORMAT_VERSION,
  HAVEN_GROUPS,
  MIME_TO_ENUM,
  normalizeHavenWhere,
  validateHavenWrite,
} from './haven.ts';
export type { HavenGroupClass, HavenNormalizedWrite } from './haven.ts';

export const name = 'storage-arkiv';
// 'credentials': resolvePrivateKey reads ctx.credentials (privateKeyRef) —
// without the declaration Cordis throws "cannot get property credentials
// without inject" on every signing path.
export const inject = ['wallet', 'tools', 'credentials'] as const;

export interface Config {
  wallet: string;
  privateKeyRef: string;
  rpcUrl: string;
  chainId?: number;
  /**
   * Name of the credential/env var holding the Arkiv RPC access key. When
   * set, requests use the keyed Rabdi endpoint instead of the heavily
   * rate-limited public one. Not a secret; `""`/unset keeps the public
   * endpoint.
   */
  accessKeyRef?: string;
}

export const Config: z<Config> = z.object({
  wallet: z.string().required(),
  privateKeyRef: z.string().required(),
  rpcUrl: z.string().required(),
  chainId: z.number().default(8453),
  accessKeyRef: z.string(),
});

/** Stable stringify with sorted object keys (retry-identical args hash identically). */
function stableStringify(value: unknown): string {
  // Bigints (u256 cells) are unquoted with an `n` suffix: distinct from both
  // numbers and quoted strings, so the ledger key never collides across types.
  if (typeof value === 'bigint') return `${value}n`;
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(',')}}`;
}

/** Content identity for one create: payload bytes + content type + attributes. */
function createKeyFor(params: { payload: Uint8Array; contentType: string; attributes?: Record<string, unknown> }): string {
  const hash = createHash('sha256');
  hash.update(params.contentType);
  hash.update('\n');
  hash.update(stableStringify(params.attributes ?? {}));
  hash.update('\n');
  hash.update(params.payload);
  return `create:${hash.digest('hex')}`;
}

/** Content identity for one batch: the ordered per-record create keys (order matters — keys map positionally). */
function batchKeyFor(records: Array<{ payload: Uint8Array; contentType: string; attributes: Record<string, unknown> }>): string {
  const hash = createHash('sha256');
  hash.update(records.map(record => createKeyFor(record)).join('\n'));
  return `batch:${hash.digest('hex')}`;
}

/** Content identity for one update: the entity key plus the new content. */
function updateKeyFor(params: { key: `0x${string}`; payload: Uint8Array; contentType: string; attributes?: Record<string, unknown> }): string {
  const hash = createHash('sha256');
  hash.update(params.key.toLowerCase());
  hash.update('\n');
  hash.update(params.contentType);
  hash.update('\n');
  hash.update(stableStringify(params.attributes ?? {}));
  hash.update('\n');
  hash.update(params.payload);
  return `update:${hash.digest('hex')}`;
}

/** Best-effort payload bytes out of an entity query hit (SDK 1.x flat row shape). */
function queryPayloadBytes(entity: { payload?: unknown; $attributes?: Record<string, { type: string; value: unknown }> }): Uint8Array | undefined {
  // SDK 1.x: `payload` is a `bytes` column — selected as a flat field or inside `$attributes`.
  const payload = entity.payload ?? entity.$attributes?.payload?.value;
  if (payload instanceof Uint8Array) return payload;
  if (typeof payload === 'string' && payload.startsWith('0x')) {
    try {
      const body = payload.slice(2);
      const bytes = new Uint8Array(body.length / 2);
      for (let index = 0; index < bytes.length; index += 1) {
        bytes[index] = Number.parseInt(body.slice(index * 2, index * 2 + 2), 16);
      }
      return bytes;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export class ArkivRuntime {
  private backend: ArkivBackend | null = null;
  /**
   * Create attempts by content key (in-flight AND settled: a settled
   * promise replays its record). Failed attempts are dropped so repeats
   * retry; a rejected promise is never replayed.
   */
  private readonly creates = new Map<string, Promise<ArkivEntityRecord>>();
  /** Update attempts by (key, content): same settled-replay / failed-retry rule. */
  private readonly updates = new Map<string, Promise<{ txHash: `0x${string}` }>>();
  /** Batch attempts by ordered content: one execute() per batch, same replay rule. */
  private readonly batches = new Map<string, Promise<Array<{ key: `0x${string}`; txHash: `0x${string}` }>>>();
  /** Disposers for the lazily registered exactly-once hooks (none while unguarded). */
  private hookDisposers: Array<() => void> | undefined;
  private readonly _privateKeyRef: string;
  private readonly _rpcUrl: string;
  private readonly _chainId?: number;
  private readonly _accessKeyRef?: string;

  constructor(private readonly ctx: Context, private readonly wallet: string, opts: { privateKeyRef: string; rpcUrl: string; chainId?: number; accessKeyRef?: string }) {
    if (!opts.privateKeyRef || !opts.rpcUrl) throw new Error('dsh-arkiv: privateKeyRef+rpcUrl required');
    this._privateKeyRef = opts.privateKeyRef;
    this._rpcUrl = opts.rpcUrl;
    this._chainId = opts.chainId;
    this._accessKeyRef = opts.accessKeyRef;
  }

  private async resolvePrivateKey(): Promise<string> {
    const ref = this._privateKeyRef;
    const creds: any = (this.ctx as any).credentials;
    let v: string | undefined;
    if (creds?.resolve) {
      try {
        const resolved = await creds.resolve(ref);
        v = typeof resolved === 'string' ? resolved : resolved?.value;
      } catch {}
    }
    if (!v) v = process.env[ref];
    if (!v) {
      throw new Error(
        `dsh-arkiv: signing credential ${ref} not found — set ${ref} (0x + 64-hex private key) in the credential store or environment, or update privateKeyRef in cordis.patch.yml`,
      );
    }
    return v;
  }

  /**
   * Resolve the Arkiv RPC access key (not a secret). Unlike the signing key
   * this is best-effort: a missing key falls back to `''` (public endpoint,
   * rate limited) rather than failing the plugin — Arkiv still works, just
   * slower. The SDK prints a one-time warning in that case.
   */
  private async resolveAccessKey(): Promise<string> {
    const ref = this._accessKeyRef;
    if (!ref) return '';
    const creds: any = (this.ctx as any).credentials;
    let v: string | undefined;
    if (creds?.resolve) {
      try {
        const resolved = await creds.resolve(ref);
        v = typeof resolved === 'string' ? resolved : resolved?.value;
      } catch {}
    }
    if (!v) v = process.env[ref];
    return v ?? '';
  }

  private async ensureBackend(): Promise<ArkivBackend> {
    if (this.backend) return this.backend;
    const getPrivateKey = () => this.resolvePrivateKey();
    const accessKey = await this.resolveAccessKey();
    this.backend = new ArkivBackend({ privateKeyRef: this._privateKeyRef, getPrivateKey, rpcUrl: this._rpcUrl, chainId: this._chainId, accessKey });
    return this.backend;
  }

  /**
   * Register the create/update read-back hooks once the guard is present.
   * Lazy (called from every write path) so registration never depends on
   * plugin mount order; a no-op while unguarded, idempotent once registered.
   */
  hook(): void {
    if (this.hookDisposers !== undefined) return;
    const guard = this.ctx.reflect.get('exactlyOnce') as
      | { registerCheck?: (name: string, fn: (check: CheckContext) => Promise<CheckDecision>) => () => void }
      | undefined;
    if (guard === null || guard === undefined || typeof guard.registerCheck !== 'function') return;
    this.hookDisposers = [
      guard.registerCheck('arkiv_create_entity', check => this.checkCreate(check.args)),
      guard.registerCheck('arkiv_update_entity', check => this.checkUpdate(check.args)),
      guard.registerCheck('arkiv_create_entities', check => this.checkBatch(check.args)),
    ];
  }

  /** Retire the read-back hooks (plugin disposal). */
  unhook(): void {
    for (const dispose of this.hookDisposers ?? []) {
      try {
        dispose();
      } catch {}
    }
    this.hookDisposers = undefined;
  }

  /**
   * Read-back hook for `arkiv_create_entity` repeats after ambiguous
   * outcomes: settled attempts replay; in-flight attempts report unknown
   * (the body attaches on dispatch); ledger misses with attributes fall
   * through to an entity query with a payload-hash match (restart cover).
   * Invalid Haven records report unknown (the re-dispatch rethrows the
   * validation error, exactly like the first attempt).
   */
  async checkCreate(input: unknown): Promise<CheckDecision> {
    this.hook();
    const args = (input ?? {}) as { path?: unknown; payload?: unknown; contentType?: unknown; attributes?: unknown; expiresIn?: unknown };
    let payload: Uint8Array;
    try {
      if (typeof args.path === 'string' && args.path !== '') {
        payload = await readFile(args.path);
      } else if (typeof args.payload === 'string') {
        payload = Buffer.from(args.payload, 'utf8');
      } else {
        return { kind: 'unknown' };
      }
    } catch {
      return { kind: 'unknown' };
    }
    if (typeof args.contentType !== 'string' || args.contentType === '') return { kind: 'unknown' };
    const attributes = (typeof args.attributes === 'object' && args.attributes !== null
      ? args.attributes as Record<string, unknown>
      : undefined);
    let write: { payload: Uint8Array; attributes: Record<string, unknown> };
    try {
      write = validateHavenWrite({
        payload,
        contentType: args.contentType,
        ...(attributes !== undefined ? { attributes } : {}),
        ...(typeof args.expiresIn === 'number' ? { expiresIn: args.expiresIn } : {}),
      });
    } catch {
      return { kind: 'unknown' };
    }
    const key = createKeyFor({
      payload: write.payload,
      contentType: args.contentType,
      attributes: write.attributes,
    });
    const prior = this.creates.get(key);
    if (prior !== undefined) {
      try {
        const record = await prior;
        return { kind: 'replay', value: { key: record.key, owner: record.owner, txHash: record.txHash } };
      } catch {
        return { kind: 'unknown' }; // in flight or failed: the body attaches or retries
      }
    }
    // Restart cover: the ledger is gone, but an attributes-targeted query
    // plus a payload-hash match still proves the create committed. A query
    // hit cannot recover the creation txHash, so the replay value says so.
    // (The write validated above, so normalized attributes always exist.)
    try {
      const found = await this.findCommitted({ payload: write.payload, contentType: args.contentType, attributes: write.attributes });
      if (found !== undefined) {
        return {
          kind: 'replay',
          value: {
            key: found.key,
            owner: found.owner,
            txHash: `unknown:verified-by-query:${found.key}`,
          },
        };
      }
    } catch {
      // The chain cannot answer: fall through to unknown.
    }
    return { kind: 'unknown' };
  }

  /**
   * One record's restart cover: the attributes-targeted query plus a
   * payload-hash match. Shared by the single and batch read-back hooks.
   */
  private async findCommitted(record: { payload: Uint8Array; contentType: string; attributes: Record<string, unknown> }): Promise<{ key: `0x${string}`; owner: `0x${string}` } | undefined> {
    const entities = await this.queryEntities({ where: record.attributes, limit: 25 });
    const want = createHash('sha256').update(record.payload).digest('hex');
    for (const entity of entities) {
      const bytes = queryPayloadBytes(entity);
      if (bytes === undefined) continue;
      if (createHash('sha256').update(bytes).digest('hex') !== want) continue;
      const ct = entity.content_type ?? entity.contentType;
      if (ct !== undefined && ct !== record.contentType) continue;
      const key = (entity.$key ?? entity.key) as `0x${string}` | undefined;
      if (key) return { key, owner: (entity.$owner ?? entity.owner ?? '0x') as `0x${string}` };
    }
    return undefined;
  }

  /**
   * Read-back hook for `arkiv_update_entity` repeats: settled attempts
   * replay, everything else reports unknown (a re-patch of identical
   * content converges anyway; invalid records report unknown and the
   * re-dispatch rethrows the validation error).
   */
  async checkUpdate(input: unknown): Promise<CheckDecision> {
    this.hook();
    const args = (input ?? {}) as { key?: unknown; path?: unknown; payload?: unknown; contentType?: unknown; attributes?: unknown; expiresIn?: unknown };
    if (typeof args.key !== 'string' || !args.key.startsWith('0x')) return { kind: 'unknown' };
    let payload: Uint8Array;
    try {
      if (typeof args.path === 'string' && args.path !== '') {
        payload = await readFile(args.path);
      } else {
        payload = Buffer.from(typeof args.payload === 'string' ? args.payload : '', 'utf8');
      }
    } catch {
      return { kind: 'unknown' };
    }
    if (typeof args.contentType !== 'string' || args.contentType === '') return { kind: 'unknown' };
    const updateAttributes = (typeof args.attributes === 'object' && args.attributes !== null
      ? args.attributes as Record<string, unknown>
      : undefined);
    let write: { payload: Uint8Array; attributes: Record<string, unknown> };
    try {
      write = validateHavenWrite({
        payload,
        contentType: args.contentType,
        ...(updateAttributes !== undefined ? { attributes: updateAttributes } : {}),
        ...(typeof args.expiresIn === 'number' ? { expiresIn: args.expiresIn } : {}),
      });
    } catch {
      return { kind: 'unknown' };
    }
    const prior = this.updates.get(updateKeyFor({
      key: args.key as `0x${string}`,
      payload: write.payload,
      contentType: args.contentType,
      attributes: write.attributes,
    }));
    if (prior === undefined) return { kind: 'unknown' };
    try {
      return { kind: 'replay', value: await prior };
    } catch {
      return { kind: 'unknown' };
    }
  }

  /**
   * Read-back hook for `arkiv_create_entities` repeats: settled batches
   * replay; the restart cover replays only when EVERY record is found
   * (one execute() is atomic, so a partial hit contradicts commit and
   * reports unknown for the model to investigate, never a replay).
   */
  async checkBatch(input: unknown): Promise<CheckDecision> {
    this.hook();
    const args = (input ?? {}) as { entities?: unknown };
    if (!Array.isArray(args.entities) || args.entities.length === 0) return { kind: 'unknown' };
    const writes: Array<{ payload: Uint8Array; contentType: string; attributes: Record<string, unknown> }> = [];
    for (const entry of args.entities) {
      const record = (entry ?? {}) as { path?: unknown; payload?: unknown; contentType?: unknown; attributes?: unknown; expiresIn?: unknown };
      let payload: Uint8Array;
      try {
        if (typeof record.path === 'string' && record.path !== '') {
          payload = await readFile(record.path);
        } else if (typeof record.payload === 'string') {
          payload = Buffer.from(record.payload, 'utf8');
        } else {
          return { kind: 'unknown' };
        }
      } catch {
        return { kind: 'unknown' };
      }
      if (typeof record.contentType !== 'string' || record.contentType === '') return { kind: 'unknown' };
      const attributes = (typeof record.attributes === 'object' && record.attributes !== null
        ? record.attributes as Record<string, unknown>
        : undefined);
      try {
        writes.push(validateHavenWrite({
          payload,
          contentType: record.contentType,
          ...(attributes !== undefined ? { attributes } : {}),
          ...(typeof record.expiresIn === 'number' ? { expiresIn: record.expiresIn } : {}),
        }));
      } catch {
        return { kind: 'unknown' };
      }
    }
    const prior = this.batches.get(batchKeyFor(writes));
    if (prior !== undefined) {
      try {
        return { kind: 'replay', value: await prior };
      } catch {
        return { kind: 'unknown' };
      }
    }
    try {
      const found: Array<{ key: `0x${string}`; txHash: string }> = [];
      for (const write of writes) {
        const hit = await this.findCommitted({ payload: write.payload, contentType: write.contentType, attributes: write.attributes });
        if (hit === undefined) return { kind: 'unknown' };
        found.push({ key: hit.key, txHash: `unknown:verified-by-query:${hit.key}` });
      }
      return { kind: 'replay', value: found };
    } catch {
      return { kind: 'unknown' };
    }
  }

  async createEntity(params: { payload: Uint8Array; contentType: string; attributes?: Record<string, unknown>; expiresIn?: number }): Promise<ArkivEntityRecord> {
    this.hook();
    // Fail-closed Haven validation FIRST: invalid records throw before the
    // ledger keys them, so no invalid attempt is ever replayed or sent.
    const write = validateHavenWrite(params);
    const key = createKeyFor({ payload: write.payload, contentType: write.contentType, attributes: write.attributes });
    const prior = this.creates.get(key);
    if (prior !== undefined) return prior;
    const task = this.doCreate({ payload: write.payload, contentType: write.contentType, attributes: write.attributes, expiresIn: write.expiresIn });
    this.creates.set(key, task);
    // Failed attempts must not replay: drop them so the repeat retries.
    // (The caller's await still observes the rejection; this sink only
    // guards the ledger's own reference.)
    task.catch(() => {
      if (this.creates.get(key) === task) this.creates.delete(key);
    });
    return task;
  }

  private async doCreate(params: { payload: Uint8Array; contentType: string; attributes?: Record<string, unknown>; expiresIn?: number }): Promise<ArkivEntityRecord> {
    const be = await this.ensureBackend();
    const grp = typeof params.attributes?.grp === 'string' ? params.attributes.grp : undefined;
    const { key, txHash } = await be.createEntity({ ...params, grp });
    const record: ArkivEntityRecord = { key, owner: '0x' as any, payload: params.payload, contentType: params.contentType, attributes: params.attributes, txHash };
    this.emitCreated(record);
    return record;
  }

  /**
   * One per-record creation event, shared by the single and batch paths.
   * (`arkiv/created` is a custom event with no global Events-map entry,
   * hence the overload complaint — same as before this method existed.)
   */
  private emitCreated(record: ArkivEntityRecord): void {
    this.ctx.emit('arkiv/created', record);
  }

  /**
   * N creates in one chain transaction (atomic all-or-nothing). Every
   * record validates BEFORE anything is sent, so one bad record rejects
   * the whole batch. Singletons delegate to the single path (dedup
   * parity, like the reference `len == 1` short-circuit).
   */
  async createEntities(records: Array<{ payload: Uint8Array; contentType: string; attributes?: Record<string, unknown>; expiresIn?: number }>): Promise<Array<{ key: `0x${string}`; txHash: `0x${string}` }>> {
    this.hook();
    if (records.length === 0) throw new Error('dsh-arkiv: batch needs at least one entity');
    if (records.length === 1) {
      const only = records[0] as { payload: Uint8Array; contentType: string; attributes?: Record<string, unknown>; expiresIn?: number };
      const record = await this.createEntity(only);
      return [{ key: record.key, txHash: record.txHash as `0x${string}` }];
    }
    const writes = records.map(record => validateHavenWrite(record));
    const key = batchKeyFor(writes);
    const prior = this.batches.get(key);
    if (prior !== undefined) return prior;
    const task = this.doBatch(writes);
    this.batches.set(key, task);
    task.catch(() => {
      if (this.batches.get(key) === task) this.batches.delete(key);
    });
    return task;
  }

  private async doBatch(writes: Array<{ payload: Uint8Array; contentType: string; attributes: Record<string, unknown>; expiresIn: number }>): Promise<Array<{ key: `0x${string}`; txHash: `0x${string}` }>> {
    const be = await this.ensureBackend();
    const records = writes.map(write => ({
      ...write,
      grp: typeof write.attributes?.grp === 'string' ? write.attributes.grp : undefined,
    }));
    const results = await be.createEntities(records);
    // One event per minted record (same shape as the single path, in order).
    for (const [index, write] of writes.entries()) {
      const hit = results[index] as { key: `0x${string}`; txHash: `0x${string}` };
      this.emitCreated({
        key: hit.key,
        owner: '0x' as any,
        payload: write.payload,
        contentType: write.contentType,
        attributes: write.attributes,
        txHash: hit.txHash,
      });
    }
    return results;
  }

  async updateEntity(params: { key: `0x${string}`; payload: Uint8Array; contentType: string; attributes?: Record<string, unknown>; expiresIn?: number }): Promise<{ txHash: `0x${string}` }> {
    this.hook();
    // Updates rewrite the whole record (like the reference patch path), so the
    // complete Haven record validates exactly like a create.
    const write = validateHavenWrite(params);
    const key = updateKeyFor({ key: params.key, payload: write.payload, contentType: write.contentType, attributes: write.attributes });
    const prior = this.updates.get(key);
    if (prior !== undefined) return prior;
    const task = this.doUpdate({ key: params.key, payload: write.payload, contentType: write.contentType, attributes: write.attributes, expiresIn: write.expiresIn });
    this.updates.set(key, task);
    task.catch(() => {
      if (this.updates.get(key) === task) this.updates.delete(key);
    });
    return task;
  }

  private async doUpdate(params: { key: `0x${string}`; payload: Uint8Array; contentType: string; attributes?: Record<string, unknown>; expiresIn?: number }): Promise<{ txHash: `0x${string}` }> {
    const be = await this.ensureBackend();
    const grp = typeof params.attributes?.grp === 'string' ? params.attributes.grp : undefined;
    return be.updateEntity({ ...params, grp });
  }

  async queryEntities(query: { where?: Record<string, unknown>; limit?: number }): Promise<ArkivEntityRecord[]> {
    const be = await this.ensureBackend();
    const where = normalizeHavenWhere(query.where);
    const entities = await be.queryEntities({ where, limit: query.limit });
    return entities.map(row => {
      const r = row as Record<string, unknown>;
      // SDK 1.x returns flat rows: system fields are `$`-prefixed and schema
      // columns (payload, content_type, …) come back as tagged ArkivValue
      // objects `{type, value}`; `$attributes` is a name → ArkivValue map.
      const unwrap = (v: unknown): unknown =>
        (v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Uint8Array)
          && 'type' in v && 'value' in v)
          ? (v as { value: unknown }).value
          : v;
      const attrs = r.$attributes as Record<string, unknown> | undefined;
      const payload = unwrap(r.payload ?? attrs?.payload);
      const contentType = unwrap(r.content_type ?? attrs?.content_type ?? r.contentType);
      const record: ArkivEntityRecord = {
        key: (r.$key ?? r.key) as `0x${string}`,
        owner: (r.$owner ?? r.owner ?? '0x') as `0x${string}`,
      };
      if (payload instanceof Uint8Array) record.payload = payload;
      else if (typeof payload === 'string' && payload.startsWith('0x')) {
        try {
          const body = payload.slice(2);
          const bytes = new Uint8Array(body.length / 2);
          for (let i = 0; i < bytes.length; i += 1) bytes[i] = Number.parseInt(body.slice(i * 2, i * 2 + 2), 16);
          record.payload = bytes;
        } catch { /* leave undefined */ }
      }
      if (typeof contentType === 'string') record.contentType = contentType;
      if (attrs) {
        record.attributes = Object.fromEntries(
          Object.entries(attrs).map(([k, v]) => [k, unwrap(v)]),
        );
      }
      if (r.$expiresAt !== undefined) record.expiresAt = r.$expiresAt as bigint;
      return record;
    });
  }
}

export const CREATE_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    key: { type: 'string', required: true },
    owner: { type: 'string', required: true },
    txHash: { type: 'string', required: true },
  },
} as const;

export const UPDATE_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    txHash: { type: 'string', required: true },
  },
} as const;

/** Array-rooted: entity query returns a JSON list (the registry validates tool output against this schema). */
export const QUERY_RESULT_SCHEMA = {
  type: 'array',
  items: { type: 'object', additionalProperties: true },
} as const;

/** bigint → number when exact, else a decimal string (lossless-JSON rule). */
function safeNumber(value: bigint): number | string {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= -BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(value)
    : value.toString(10)
}

/** Deep bigint/bytes → JSON conversion for SDK-shaped values. */
function toJsonSafe(value: unknown): unknown {
  if (typeof value === 'bigint') return safeNumber(value)
  if (value instanceof Uint8Array) return `0x${Buffer.from(value).toString('hex')}`
  if (Array.isArray(value)) return value.map(toJsonSafe)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, toJsonSafe(v)]))
  }
  return value
}

/**
 * Lossless-JSON projection for one entity query hit (tool-output boundary
 * only — the runtime keeps raw bytes/bigints for its read-back hooks).
 * Payload bytes become a content pointer (sha256 + size), never raw bytes.
 */
export function toJsonSafeRecord(record: ArkivEntityRecord): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (record.key !== undefined) out.key = record.key
  if (record.owner !== undefined) out.owner = record.owner
  if (record.contentType !== undefined) out.contentType = record.contentType
  if (record.txHash !== undefined) out.txHash = record.txHash
  if (record.expiresAt !== undefined) out.expiresAt = typeof record.expiresAt === 'bigint' ? safeNumber(record.expiresAt) : record.expiresAt
  if (record.attributes !== undefined) out.attributes = toJsonSafe(record.attributes)
  if (record.payload !== undefined) {
    out.payloadSha256 = createHash('sha256').update(record.payload).digest('hex')
    out.payloadBytes = record.payload.length
  }
  return out
}

/**
 * Content pointer for write-tool ops logs: piece (encrypted) XOR fcid
 * (clear), targets count for drip series. Pointer only — never payload
 * bytes, mirroring the tool-output boundary below.
 */
export function payloadPointer(payload: Uint8Array): string {
  try {
    const parsed = JSON.parse(Buffer.from(payload).toString('utf8')) as Record<string, unknown>
    if (typeof parsed.piece === 'string') return `piece=${parsed.piece}`
    if (typeof parsed.fcid === 'string') return `fcid=${parsed.fcid}`
    if (Array.isArray(parsed.targets)) return `targets=${parsed.targets.length}`
  } catch { /* fall through to the pointer-less form */ }
  return 'pointer=(none)'
}

/** Batch creates return one {key, txHash} per record, in order (one shared txHash). */
export const BATCH_RESULT_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    additionalProperties: false,
    properties: {
      key: { type: 'string', required: true },
      txHash: { type: 'string', required: true },
    },
  },
} as const;

/** Read a local JSON payload file with actionable recovery messaging on IO errors. */
async function readPayloadFile(path: string, tool: string): Promise<Uint8Array> {
  try {
    return await readFile(path);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException)?.code ?? 'IO_ERROR';
    throw new Error(
      `dsh-arkiv: ${tool} cannot read payload file ${JSON.stringify(path)} (${code}) — pass an existing JSON file via path or pass inline JSON via payload`,
      { cause: error },
    );
  }
}

function entityLabel(attributes?: Record<string, unknown>): string {
  const grp = typeof attributes?.grp === 'string' ? attributes.grp : '';
  const title = typeof attributes?.title === 'string' ? attributes.title : '';
  if (grp && title) return ` (${grp} "${title}")`;
  if (grp) return ` (${grp})`;
  if (title) return ` ("${title}")`;
  return '';
}

/** Model-facing renderer for `arkiv_create_entity`. */
export function renderArkivCreate(
  args: { attributes?: Record<string, unknown> },
  value: { key: string; owner?: string; txHash: string },
): { type: 'text'; text: string }[] {
  const label = entityLabel(args?.attributes);
  const replayed = value.txHash.startsWith('unknown:verified-by-query:');
  const head = replayed
    ? `${value.key}: already committed${label} (replayed by chain query; ${value.txHash})`
    : `${value.key}: created${label} tx ${value.txHash}`;
  return [{
    type: 'text',
    text: `${head}\nNext: verify on-chain with arkiv_query({ where: { "$key": "${value.key}" } }) or rewrite later with arkiv_update_entity.`,
  }];
}

/** Model-facing renderer for `arkiv_update_entity`. */
export function renderArkivUpdate(
  args: { key?: string; attributes?: Record<string, unknown>; expiresIn?: number },
  value: { txHash: string },
): { type: 'text'; text: string }[] {
  const key = args?.key ?? '(entity)';
  const label = entityLabel(args?.attributes);
  const expiry = args?.expiresIn !== undefined ? `, expiry extended ${args.expiresIn}s` : '';
  return [{
    type: 'text',
    text: `${key}: updated${label} tx ${value.txHash}${expiry}\nNext: verify the rewritten record with arkiv_query({ where: { "$key": "${key}" } }).`,
  }];
}

/** Model-facing renderer for `arkiv_create_entities`. */
export function renderArkivBatch(
  args: { entities?: Array<{ attributes?: Record<string, unknown> }> },
  value: Array<{ key: string; txHash: string }>,
): { type: 'text'; text: string }[] {
  const lines = value.map((hit, index) => {
    const label = entityLabel(args?.entities?.[index]?.attributes);
    return `${hit.key}: created tx ${hit.txHash}${label}`;
  });
  const sharedTx = value[0]?.txHash;
  const header = sharedTx !== undefined
    ? `Created ${value.length} Arkiv ${value.length === 1 ? 'entity' : 'entities'} (tx ${sharedTx}):`
    : `Created ${value.length} Arkiv entities:`;
  lines.unshift(header);
  lines.push('Next: verify minted records with arkiv_query (by "$key", "sha256_ct", or "series_ref").');
  return [{ type: 'text', text: lines.join('\n') }];
}

/** Model-facing renderer for `arkiv_query`. */
export function renderArkivQuery(
  args: { where?: Record<string, unknown>; limit?: number },
  value: Record<string, unknown>[],
): { type: 'text'; text: string }[] {
  const filterEntries = Object.entries(args?.where ?? {});
  const filterSummary = filterEntries.length > 0 ? JSON.stringify(args.where) : '(all entities)';
  if (value.length === 0) {
    const guidance = filterEntries.length > 0
      ? 'Check type-exact filters (gate_type/gate_chain/gate_epoch/mime/drip_idx/mcap_usd must be numbers; system keys use "$key"/"$owner"/"$creator") or broaden/omit where.'
      : 'No entities exist yet on this chain — create one with arkiv_create_entity.';
    return [{
      type: 'text',
      text: `No Arkiv entities matched ${filterSummary}.\n${guidance}`,
    }];
  }
  const summaryLines = value.map((hit, idx) => {
    const attrs = (hit.attributes ?? {}) as Record<string, unknown>;
    const grp = typeof attrs.grp === 'string' ? attrs.grp : 'unknown-grp';
    const title = typeof attrs.title === 'string' ? ` "${attrs.title}"` : '';
    const gate = attrs.gate_type !== undefined
      ? ` [v${String(attrs.gate_type)} gate${typeof attrs.gate_token === 'string' ? ` ${attrs.gate_token}` : ''}]`
      : ' [clear]';
    const bytes = typeof hit.payloadBytes === 'number' ? `, ${hit.payloadBytes}B` : '';
    return `${idx + 1}. ${String(hit.key ?? '?')} — ${grp}${title}${gate}${bytes}`;
  });
  const limitNote = args?.limit !== undefined && value.length >= args.limit
    ? ` (reached limit=${args.limit}; raise limit or narrow where if more may exist)`
    : '';
  return [{
    type: 'text',
    text: [
      `Found ${value.length} Arkiv ${value.length === 1 ? 'entity' : 'entities'} matching ${filterSummary}${limitNote}:`,
      ...summaryLines,
      '',
      JSON.stringify(value, null, 2),
      '',
      'Next: use arkiv_update_entity({ key, ... }) to rewrite a record, or inspect gate terms with aol_gate_info.',
    ].join('\n'),
  }];
}

export function apply(ctx: Context, config: Config): void {
  const arkiv = new ArkivRuntime(ctx, config.wallet, { privateKeyRef: config.privateKeyRef, rpcUrl: config.rpcUrl, chainId: config.chainId, accessKeyRef: config.accessKeyRef });
  ctx.provide('arkiv', arkiv);

  // The read-back hooks register lazily from the runtime's write paths
  // (mount-order-proof); this effect only retires them on disposal.
  ctx.effect(() => () => arkiv.unhook());

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'arkiv_create_entity',
    description:
      'Create one Haven Arkiv entity (ARKIV_FORMAT v2.3.0, validated before signing). '
      + 'Pass contentType:"application/json", attributes (grp, title, sha256_ct, plus numeric gate_type 1|3, gate_token, gate_chain, gate_threshold > 0, and gate_epoch for v3 when gated; or drip series/part coordinates), '
      + 'and JSON payload via path or payload (piece + gate JSON for sealed content, XOR fcid for clear free content; name required on audio/image/text/file/custom groups; expiresIn must be even seconds, defaults 4w full, 52w series, 12w parts). '
      + 'Returns { key, owner, txHash }. '
      + 'Next: check duplicates or read back with arkiv_query; for multi-record releases (e.g. drip parts), use arkiv_create_entities for one atomic tx; rewrite later with arkiv_update_entity.',
    parameters: {
      path: { type: 'string', description: 'Local JSON payload file path. Pass exactly one of path or payload.' },
      payload: { type: 'string', description: 'Inline UTF-8 JSON payload string (piece+gate XOR fcid). Pass exactly one of path or payload.' },
      contentType: { type: 'string', description: 'Must be "application/json" (Haven entities are JSON records).', required: true } as any,
      attributes: { type: 'object', additionalProperties: true, description: 'Haven attributes (grp, title, sha256_ct, mime 0-14, video-only dur_s, and gate corpus or drip coordinates; deleted v1.x keys rejected).', required: true } as any,
      expiresIn: { type: 'number', description: 'Optional lifetime in even seconds (2s block multiple; defaults: 4w full/generic, 52w series, 12w parts).' } as any,
    },
    output: {
      schema: CREATE_RESULT_SCHEMA,
      render: (args, value) => renderArkivCreate(args as { attributes?: Record<string, unknown> }, value as { key: string; owner: string; txHash: string }),
    },
    async execute(args: { path?: string; payload?: string; contentType: string; attributes?: Record<string, unknown>; expiresIn?: number }): Promise<{ key: string; owner: string; txHash: string }> {
      if ((args.path === undefined) === (args.payload === undefined)) {
        throw new Error('dsh-arkiv: arkiv_create_entity requires exactly one of path or payload');
      }
      const payload = args.path !== undefined ? await readPayloadFile(args.path, 'arkiv_create_entity') : Buffer.from(args.payload as string, 'utf8');
      console.log(`[arkiv_create_entity] called src=${args.path ?? `inline(${payload.length}B)`} ${payloadPointer(payload)}`);
      const record = await arkiv.createEntity({
        payload,
        contentType: args.contentType,
        ...(args.attributes !== undefined ? { attributes: args.attributes } : {}),
        ...(args.expiresIn !== undefined ? { expiresIn: args.expiresIn } : {}),
      });
      // Project to the declared output shape: the full record carries payload
      // bytes that are neither JSON nor model-meaningful, and the registry
      // rejects undeclared keys under additionalProperties:false.
      console.log(`[arkiv_create_entity] done key=${record.key} txHash=${record.txHash} ${payloadPointer(payload)}`);
      return { key: record.key as string, owner: record.owner as string, txHash: record.txHash as string };
    },
    presentCall: args => {
      const attrs = args.attributes as Record<string, unknown> | undefined;
      const label = args.path ? basename(args.path) : (typeof attrs?.title === 'string' ? attrs.title : 'payload');
      return { card: 'generic', title: `Create Arkiv entity ${label}`, kind: 'execute' };
    },
  })));

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'arkiv_update_entity',
    description:
      'Rewrite an existing Haven Arkiv entity in full (ARKIV_FORMAT v2.3.0, validated before signing — send the complete record, not a sparse patch). '
      + 'Pass the 0x entity key (from arkiv_create_entity or arkiv_query), contentType:"application/json", complete attributes, and complete JSON payload via path or payload, plus optional expiresIn (even seconds) to extend expiry. '
      + 'Returns { txHash }. Next: verify the rewritten entity with arkiv_query({ where: { "$key": key } }).',
    parameters: {
      key: { type: 'string', required: true, description: 'Existing Arkiv entity key (0x… from arkiv_create_entity or arkiv_query).' },
      path: { type: 'string', description: 'Local JSON file holding the complete replacement payload. Pass exactly one of path or payload.' } as any,
      payload: { type: 'string', description: 'Inline UTF-8 JSON replacement payload string. Pass exactly one of path or payload.' } as any,
      contentType: { type: 'string', required: true, description: 'Must be "application/json".' } as any,
      attributes: { type: 'object', additionalProperties: true, description: 'Complete Haven attributes for the rewritten record (replaces prior attributes).', required: true } as any,
      expiresIn: { type: 'number', description: 'Optional new lifetime in even seconds to extend entity expiry.' } as any,
    },
    output: {
      schema: UPDATE_RESULT_SCHEMA,
      render: (args, value) => renderArkivUpdate(args as { key?: string; attributes?: Record<string, unknown>; expiresIn?: number }, value as { txHash: string }),
    },
    async execute(args: { key: string; path?: string; payload?: string; contentType: string; attributes?: Record<string, unknown>; expiresIn?: number }): Promise<{ txHash: string }> {
      if (typeof args.key !== 'string' || !/^0x[0-9a-fA-F]+$/.test(args.key.trim())) {
        throw new Error(`dsh-arkiv: arkiv_update_entity requires a valid 0x entity key (get one from arkiv_create_entity or arkiv_query), got ${JSON.stringify(args.key)}`);
      }
      if ((args.path === undefined) === (args.payload === undefined)) {
        throw new Error('dsh-arkiv: arkiv_update_entity requires exactly one of path or payload');
      }
      const key = args.key.trim() as `0x${string}`;
      const p = args.path !== undefined ? await readPayloadFile(args.path, 'arkiv_update_entity') : Buffer.from(args.payload as string, 'utf8');
      console.log(`[arkiv_update_entity] called key=${key} src=${args.path ?? `inline(${p.length}B)`} ${payloadPointer(p)}`);
      const updated = await arkiv.updateEntity({
        key,
        payload: p,
        contentType: args.contentType,
        ...(args.attributes !== undefined ? { attributes: args.attributes } : {}),
        ...(args.expiresIn !== undefined ? { expiresIn: args.expiresIn } : {}),
      });
      console.log(`[arkiv_update_entity] done key=${key} txHash=${updated.txHash} ${payloadPointer(p)}`);
      return { txHash: updated.txHash };
    },
    presentCall: args => ({ card: 'generic', title: `Update Arkiv ${args.key}`, kind: 'execute' }),
  })));

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'arkiv_create_entities',
    description:
      'Create N Haven Arkiv entities atomically in ONE chain transaction (all-or-nothing — ideal for multi-record releases such as drip parts linked to a series). '
      + 'Pass an ordered entities array where each item matches arkiv_create_entity ({ path | payload, contentType:"application/json", attributes, expiresIn? }); every item validates before broadcast so one bad item aborts the batch with zero gas spent. '
      + 'Returns [{ key, txHash }] in input order under the shared txHash (singletons delegate to arkiv_create_entity). '
      + 'Next: read back minted entities with arkiv_query (e.g. by "$key", "sha256_ct", or "series_ref").',
    parameters: {
      entities: {
        type: 'array',
        required: true,
        description: 'Ordered entity records to mint in one atomic transaction.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', description: 'Local JSON payload file path. Exactly one of path or payload per record.' },
            payload: { type: 'string', description: 'Inline UTF-8 JSON payload string. Exactly one of path or payload per record.' },
            contentType: { type: 'string', description: 'Must be "application/json".', required: true },
            attributes: { type: 'object', additionalProperties: true, description: 'Haven attributes for this record (ARKIV_FORMAT v2.3.0).', required: true },
            expiresIn: { type: 'number', description: 'Optional lifetime in even seconds (defaults per group).' },
          },
        },
      } as any,
    },
    output: {
      schema: BATCH_RESULT_SCHEMA,
      render: (args, value) => renderArkivBatch(args as { entities?: Array<{ attributes?: Record<string, unknown> }> }, value as Array<{ key: string; txHash: string }>),
    },
    async execute(args: { entities: Array<{ path?: string; payload?: string; contentType: string; attributes?: Record<string, unknown>; expiresIn?: number }> }): Promise<Array<{ key: string; txHash: string }>> {
      if (!Array.isArray(args.entities) || args.entities.length === 0) {
        throw new Error('dsh-arkiv: arkiv_create_entities requires at least one entity in entities[]');
      }
      console.log(`[arkiv_create_entities] called count=${args.entities.length}`);
      const records: Array<{ payload: Uint8Array; contentType: string; attributes?: Record<string, unknown>; expiresIn?: number }> = [];
      for (const [index, entry] of args.entities.entries()) {
        if ((entry.path === undefined) === (entry.payload === undefined)) {
          throw new Error(`dsh-arkiv: entity ${index} requires exactly one of path or payload`);
        }
        records.push({
          payload: entry.path !== undefined ? await readPayloadFile(entry.path, `arkiv_create_entities[${index}]`) : Buffer.from(entry.payload as string, 'utf8'),
          contentType: entry.contentType,
          ...(entry.attributes !== undefined ? { attributes: entry.attributes } : {}),
          ...(entry.expiresIn !== undefined ? { expiresIn: entry.expiresIn } : {}),
        });
      }
      const results = await arkiv.createEntities(records);
      console.log(`[arkiv_create_entities] done keys=${results.map(r => r.key).join(',')} txHash=${results[0]?.txHash ?? '(none)'}`);
      return results as Array<{ key: string; txHash: string }>;
    },
    presentCall: (args: { entities: unknown }) => ({ card: 'generic', title: `Create ${Array.isArray(args.entities) ? args.entities.length : 0} Arkiv entities (batch)`, kind: 'execute' }),
  })));

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'arkiv_query',
    description:
      'Query Haven Arkiv entities by attributes (all filters ANDed; read-only, no gas). '
      + 'Pass optional where filters and limit: numeric attributes (gate_type, gate_chain, gate_epoch, mime, dur_s, drip_idx, mcap_usd) must be numbers; hex values (gate_token, sha256_ct, series_ref) normalize automatically; system fields use "$key", "$owner", "$creator", "$expiresAt". '
      + 'Returns lossless JSON records with key, owner, attributes, expiresAt, and payload pointer (payloadSha256 + payloadBytes). '
      + 'Next: check for duplicates before arkiv_create_entity, rewrite a hit via arkiv_update_entity, or inspect gate terms via aol_gate_info.',
    parameters: {
      where: { type: 'object', additionalProperties: true, description: 'Attribute filter (all keys ANDed), e.g. { grp: "haven.video.full", gate_type: 3 }, { sha256_ct: "<64 hex>" }, or { "$key": "0x…" }.' } as any,
      limit: { type: 'number', description: 'Optional positive integer max results.' } as any,
    },
    output: {
      schema: QUERY_RESULT_SCHEMA,
      render: (args, value) => renderArkivQuery(args as { where?: Record<string, unknown>; limit?: number }, value as Record<string, unknown>[]),
    },
    async execute(args: { where?: Record<string, unknown>; limit?: number }): Promise<Record<string, unknown>[]> {
      if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit <= 0)) {
        throw new Error(`dsh-arkiv: arkiv_query limit must be a positive integer, got ${JSON.stringify(args.limit)}`);
      }
      const hits = await arkiv.queryEntities({
        ...(args.where !== undefined ? { where: args.where } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
      });
      return hits.map(toJsonSafeRecord);
    },
    presentCall: args => ({ card: 'generic', title: `Query Arkiv ${JSON.stringify(args.where ?? {})}`, kind: 'read' }),
  })));
}
