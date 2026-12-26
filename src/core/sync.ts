import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  getChainHead,
  sendChainStubs,
  sendDecision,
  type ApiResponse,
  type DecisionPayload,
} from '../api/client.js';
import { getConfig, getOrGenerateWorkstationGuid } from './config.js';
import { computeJsonSha256, signPayload } from './crypto.js';
import { linkPendingCommits, readLedger, type LedgerRecord } from './ledger.js';
import {
  getSyncLockDir,
  localOnlySet,
  markLocalOnly,
  readSyncState,
  updateSyncState,
  type SyncBlocked,
} from './sync-state.js';

export type { SyncBlocked };
export { markLocalOnly };

export const SYNC_LOCK_STALE_MS = 60_000;
export const STUB_BATCH_MAX = 500;

const BACKOFF_START_MS = 60_000;
const BACKOFF_CAP_MS = 6 * 60 * 60 * 1000;
const HEX64 = /^[0-9a-f]{64}$/;

export type PendingGroup =
  | { kind: 'full'; records: [LedgerRecord] }
  | { kind: 'stubs'; records: LedgerRecord[] };

export interface ChainStub {
  parent_record_hash: string;
  record_hash: string;
}

export interface ChainStubsBatch {
  id: string;
  record_type: 'chain_stubs';
  workstation_guid: string;
  timestamp: string;
  key_storage: string;
  parent_record_hash: string;
  stubs: ChainStub[];
  record_hash?: string;
  ed25519_signature?: string;
}

export interface SyncRunResult {
  exitCode: number;
  blocked: SyncBlocked | null;
  sent: number;
  skipped: boolean;
  lines: string[];
}

interface RunCtx extends SyncRunResult {
  retryLater: boolean;
  lastError?: string;
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function rec(r: LedgerRecord): Record<string, any> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return r as unknown as Record<string, any>;
}

function isCommitLink(r: LedgerRecord): boolean {
  return rec(r).record_type === 'commit_link';
}

function hashOf(r: LedgerRecord): string {
  return String(rec(r).record_hash || '');
}

/**
 * ASSUMPTION: updateSyncState accepts a partial patch object.
 * If yours takes an updater function instead, change only this wrapper.
 */
function patchState(patch: Record<string, unknown>): void {
  updateSyncState(patch as never);
}

function stateSnapshot(): Record<string, unknown> {
  return readSyncState() as unknown as Record<string, unknown>;
}

/* ------------------------------------------------------------------ */
/* Pending calculation                                                 */
/* ------------------------------------------------------------------ */

export function pendingAfterHead(
  records: LedgerRecord[],
  chainHead: string
): LedgerRecord[] | 'missing_head' {
  const hashed = records.filter((r) => Boolean(rec(r).record_hash));
  if (chainHead === 'GENESIS') {
    return hashed;
  }
  const idx = hashed.findIndex((r) => hashOf(r) === chainHead);
  if (idx === -1) {
    return 'missing_head';
  }
  return hashed.slice(idx + 1);
}

function isContiguous(pending: LedgerRecord[], head: string): boolean {
  let prev = head;
  for (const r of pending) {
    if (rec(r).parent_record_hash !== prev) {
      return false;
    }
    prev = hashOf(r);
  }
  return true;
}

/**
 * Groups pending records in chain order. A record is sent as a hash-only stub when
 * the user kept it local, or when it is a commit_link whose target decision is local-only
 * (the server only holds a stub for that decision, so a full link would be rejected).
 * `all` must be the whole ledger so targets that sit before the server head are found.
 */
export function groupPending(
  pending: LedgerRecord[],
  localOnly: Set<string>,
  all: LedgerRecord[] = pending
): PendingGroup[] {
  const decisionHashById = new Map<string, string>();
  for (const r of all) {
    if (!isCommitLink(r) && hashOf(r)) {
      decisionHashById.set(String(rec(r).id), hashOf(r));
    }
  }

  const isStub = (r: LedgerRecord): boolean => {
    if (localOnly.has(hashOf(r))) {
      return true;
    }
    if (isCommitLink(r)) {
      const targetHash = decisionHashById.get(String(rec(r).target_decision_id));
      return Boolean(targetHash && localOnly.has(targetHash));
    }
    return false;
  };

  const groups: PendingGroup[] = [];
  for (const r of pending) {
    if (isStub(r)) {
      const last = groups[groups.length - 1];
      if (last && last.kind === 'stubs' && last.records.length < STUB_BATCH_MAX) {
        last.records.push(r);
      } else {
        groups.push({ kind: 'stubs', records: [r] });
      }
    } else {
      groups.push({ kind: 'full', records: [r] });
    }
  }
  return groups;
}

/** Marks commit_link records as local-only when their target decision is local-only. */
export function propagateLocalOnly(): void {
  const ledger = readLedger();
  const localOnly = localOnlySet();
  if (localOnly.size === 0) {
    return;
  }

  const decisionHashById = new Map<string, string>();
  for (const r of ledger) {
    if (!isCommitLink(r) && hashOf(r)) {
      decisionHashById.set(String(rec(r).id), hashOf(r));
    }
  }

  const toMark: string[] = [];
  for (const r of ledger) {
    if (isCommitLink(r) && hashOf(r) && !localOnly.has(hashOf(r))) {
      const targetHash = decisionHashById.get(String(rec(r).target_decision_id));
      if (targetHash && localOnly.has(targetHash)) {
        toMark.push(hashOf(r));
      }
    }
  }
  if (toMark.length > 0) {
    markLocalOnly(toMark);
  }
}

/* ------------------------------------------------------------------ */
/* Stub batches                                                        */
/* ------------------------------------------------------------------ */

/**
 * ASSUMPTION: computeJsonSha256(obj) hashes the RFC 8785 canonical JSON of obj (hex),
 * and signPayload(obj) signs the same canonical bytes with the workstation key
 * (base64url). If your crypto.ts differs, adapt only this function, and confirm with
 * a shared chain_stubs test vector against the backend.
 */
async function signBatch(
  unsigned: Omit<ChainStubsBatch, 'record_hash' | 'ed25519_signature'>
): Promise<ChainStubsBatch> {
  const record_hash = await computeJsonSha256(unsigned as unknown as Record<string, unknown>);
  const ed25519_signature = await signPayload(unsigned as never);
  return { ...unsigned, record_hash, ed25519_signature } as ChainStubsBatch;
}

export async function buildStubBatch(
  records: LedgerRecord[],
  workstationGuid: string,
  keyStorage: string
): Promise<ChainStubsBatch> {
  if (records.length === 0) {
    throw new Error('empty stub batch');
  }
  const stubs: ChainStub[] = records.map((r) => ({
    parent_record_hash: String(rec(r).parent_record_hash),
    record_hash: hashOf(r),
  }));

  return signBatch({
    id: randomUUID(),
    record_type: 'chain_stubs',
    workstation_guid: workstationGuid,
    timestamp: new Date().toISOString(),
    key_storage: keyStorage,
    parent_record_hash: stubs[0].parent_record_hash,
    stubs,
  });
}

/* ------------------------------------------------------------------ */
/* Locking (own implementation so the lock can be refreshed)           */
/* ------------------------------------------------------------------ */

interface SyncLock {
  touch(): void;
  release(): void;
}

function pidAlive(pid: unknown): boolean {
  if (typeof pid !== 'number') {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function lockIsStale(dir: string): boolean {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf-8'));
    if (!pidAlive(meta.pid)) {
      return true;
    }
    return Date.now() - Number(meta.time) > SYNC_LOCK_STALE_MS;
  } catch {
    try {
      return Date.now() - fs.statSync(dir).mtimeMs > SYNC_LOCK_STALE_MS;
    } catch {
      return true;
    }
  }
}

function isLockHeld(): boolean {
  const dir = getSyncLockDir();
  return fs.existsSync(dir) && !lockIsStale(dir);
}

function acquireSyncLock(): SyncLock | null {
  const dir = getSyncLockDir();
  try {
    fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  } catch {
    return null;
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.mkdirSync(dir);
      const metaFile = path.join(dir, 'meta.json');
      const write = (): void => {
        fs.writeFileSync(metaFile, JSON.stringify({ pid: process.pid, time: Date.now() }));
      };
      write();
      return {
        touch: () => {
          try {
            write();
          } catch {}
        },
        release: () => {
          try {
            fs.rmSync(dir, { recursive: true, force: true });
          } catch {}
        },
      };
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        return null;
      }
      if (lockIsStale(dir)) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          return null;
        }
        continue;
      }
      return null;
    }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Response handling                                                   */
/* ------------------------------------------------------------------ */

type Endpoint = 'chain_head' | 'decide' | 'chain_stubs';

type Outcome =
  | { kind: 'ok' }
  | { kind: 'conflict' }
  | { kind: 'block'; reason: string }
  | { kind: 'backoff'; retryAfterSec?: number; errorCode: string };

function errorCode(body: Record<string, unknown>): string {
  const raw = body.error ?? body.code;
  let code = '';
  if (typeof raw === 'string') {
    code = raw;
  } else if (raw && typeof raw === 'object' && typeof (raw as { code?: unknown }).code === 'string') {
    code = (raw as { code: string }).code;
  }
  return code.toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 40) || 'unknown';
}

function networkLastError(body: Record<string, unknown>): string {
  const code = errorCode(body);
  if (code === 'redirect' || code === 'insecure_url') {
    return code;
  }
  if (code === 'dns' || code === 'timeout' || code === 'tls' || code === 'refused' || code === 'other') {
    return `network:${code}`;
  }
  return 'network:other';
}

function parseRetryAfter(res: ApiResponse): number | undefined {
  const raw = res.headers?.['retry-after'];
  if (!raw) {
    return undefined;
  }
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs > 0) {
    return secs;
  }
  const date = Date.parse(raw);
  if (!Number.isNaN(date)) {
    const diff = Math.ceil((date - Date.now()) / 1000);
    return diff > 0 ? diff : undefined;
  }
  return undefined;
}

function classify(res: ApiResponse, endpoint: Endpoint): Outcome {
  const s = res.status;
  if (s === 200 || s === 201) {
    return { kind: 'ok' };
  }
  if (s === 409) {
    return { kind: 'conflict' };
  }
  if (s === 426) {
    return { kind: 'block', reason: 'upgrade_required' };
  }
  if (s === 401) {
    return { kind: 'block', reason: 'auth' };
  }
  if (s === 403) {
    return { kind: 'block', reason: 'forbidden' };
  }
  if (s === 404) {
    return { kind: 'block', reason: endpoint === 'chain_stubs' ? 'unsupported' : 'forbidden' };
  }
  if (s === 422) {
    return { kind: 'block', reason: `rejected:${errorCode(res.body)}` };
  }
  if (s === 429) {
    return { kind: 'backoff', retryAfterSec: parseRetryAfter(res), errorCode: 'http_429' };
  }
  if (s === 0) {
    return { kind: 'backoff', errorCode: networkLastError(res.body) };
  }
  if (s >= 500) {
    return { kind: 'backoff', errorCode: `http_${s}` };
  }
  return { kind: 'block', reason: `rejected:http_${s}` };
}

function scheduleBackoff(errCode: string, retryAfterSec?: number): void {
  const prev = Number(stateSnapshot().backoff_ms) || 0;
  let ms = prev > 0 ? Math.min(prev * 2, BACKOFF_CAP_MS) : BACKOFF_START_MS;
  if (retryAfterSec && retryAfterSec > 0) {
    ms = Math.min(Math.max(ms, retryAfterSec * 1000), BACKOFF_CAP_MS);
  }
  const now = new Date();
  patchState({
    backoff_ms: ms,
    next_attempt_at: new Date(now.getTime() + ms).toISOString(),
    last_error: errCode,
    last_attempt_at: now.toISOString(),
  });
}

function stopBlocked(ctx: RunCtx, reason: string, recordHash?: string): void {
  ctx.blocked = reason as SyncBlocked;
  ctx.lastError = reason;
  patchState({
    blocked: reason,
    rejected_record: recordHash ?? null,
    last_error: reason,
    last_attempt_at: new Date().toISOString(),
  });
}

function applyStop(ctx: RunCtx, outcome: Outcome, recordHash?: string): void {
  if (outcome.kind === 'block') {
    stopBlocked(ctx, outcome.reason, recordHash);
  } else if (outcome.kind === 'backoff') {
    ctx.retryLater = true;
    ctx.lastError = outcome.errorCode;
    scheduleBackoff(outcome.errorCode, outcome.retryAfterSec);
  }
}

function clearStopState(): void {
  patchState({
    blocked: null,
    rejected_record: null,
    next_attempt_at: null,
    backoff_ms: 0,
    last_error: null,
    last_attempt_at: new Date().toISOString(),
  });
}

/** Call after a successful pair so a previous auth/forbidden block does not linger. */
export function clearSyncBlock(): void {
  try {
    clearStopState();
  } catch {}
}

/* ------------------------------------------------------------------ */
/* Queue                                                               */
/* ------------------------------------------------------------------ */

async function sendGroups(
  groups: PendingGroup[],
  guid: string,
  keyStorage: string,
  ctx: RunCtx,
  lock: SyncLock
): Promise<'done' | 'conflict' | 'stopped'> {
  for (const g of groups) {
    const firstHash = hashOf(g.records[0]);
    const lastHash = hashOf(g.records[g.records.length - 1]);
    let res: ApiResponse;
    let endpoint: Endpoint;

    if (g.kind === 'full') {
      endpoint = 'decide';
      res = await sendDecision(g.records[0] as unknown as DecisionPayload);
    } else {
      endpoint = 'chain_stubs';
      const batch = await buildStubBatch(g.records, guid, keyStorage);
      res = await sendChainStubs(batch as unknown as Record<string, unknown>);
    }
    lock.touch();

    const outcome = classify(res, endpoint);
    if (outcome.kind === 'ok') {
      ctx.sent += g.records.length;
      patchState({ server_head: lastHash });
      continue;
    }
    if (outcome.kind === 'conflict') {
      return 'conflict';
    }
    applyStop(ctx, outcome, firstHash);
    return 'stopped';
  }
  return 'done';
}

async function drain(
  guid: string,
  keyStorage: string,
  ctx: RunCtx,
  out: (message: string) => void,
  lock: SyncLock
): Promise<void> {
  let refetched = false;

  for (let round = 0; round < 2; round++) {
    propagateLocalOnly();

    const headRes = await getChainHead(guid);
    lock.touch();
    const headOutcome = classify(headRes, 'chain_head');
    if (headOutcome.kind !== 'ok') {
      applyStop(
        ctx,
        headOutcome.kind === 'conflict' ? { kind: 'block', reason: 'chain_divergence' } : headOutcome
      );
      return;
    }

    const head = String(headRes.body.chain_head ?? '');
    if (head !== 'GENESIS' && !HEX64.test(head)) {
      stopBlocked(ctx, 'rejected:bad_chain_head');
      return;
    }
    patchState({ server_head: head });

    const ledger = readLedger();
    const pending = pendingAfterHead(ledger, head);
    if (pending === 'missing_head') {
      stopBlocked(ctx, 'chain_divergence');
      return;
    }
    if (pending.length === 0) {
      clearStopState();
      out('Nothing to sync.');
      return;
    }
    if (!isContiguous(pending, head)) {
      stopBlocked(ctx, 'chain_divergence');
      return;
    }

    const groups = groupPending(pending, localOnlySet(), ledger);
    const result = await sendGroups(groups, guid, keyStorage, ctx, lock);

    if (result === 'done') {
      clearStopState();
      out(`Synced ${ctx.sent} record(s).`);
      return;
    }
    if (result === 'stopped') {
      return;
    }
    // conflict: refetch the server head once, then give up
    if (refetched) {
      stopBlocked(ctx, 'chain_divergence');
      return;
    }
    refetched = true;
  }

  stopBlocked(ctx, 'chain_divergence');
}

export async function runSyncQueue(options: { background?: boolean } = {}): Promise<SyncRunResult> {
  const background = Boolean(options.background);
  const ctx: RunCtx = {
    exitCode: 0,
    blocked: null,
    sent: 0,
    skipped: false,
    lines: [],
    retryLater: false,
  };
  const out = (message: string): void => {
    ctx.lines.push(message);
    if (!background) {
      console.log(message);
    }
  };

  let lock: SyncLock | null = null;
  try {
    const config = getConfig();
    if (!config.apiKey) {
      ctx.skipped = true;
      if (!background) {
        out('Not paired. Run: anchor pair <api-key>');
        ctx.exitCode = 1;
      }
      return ctx;
    }

    const state = stateSnapshot();
    if (background) {
      const nextAt = state.next_attempt_at ? Date.parse(String(state.next_attempt_at)) : 0;
      if (state.blocked || (nextAt && nextAt > Date.now())) {
        ctx.skipped = true;
        return ctx;
      }
    } else if (state.blocked) {
      // An explicit manual run retries a blocked queue.
      patchState({ blocked: null, rejected_record: null });
    }

    lock = acquireSyncLock();
    if (!lock) {
      ctx.skipped = true;
      if (!background) {
        out('Another sync is already running.');
      }
      return ctx;
    }

    const guid = config.workstationGuid || getOrGenerateWorkstationGuid();
    const keyStorage = String(config.keyStorage || 'file');
    await drain(guid, keyStorage, ctx, out, lock);

    if (!background) {
      if (ctx.blocked) {
        ctx.exitCode = 1;
      } else if (ctx.retryLater) {
        out(`Cloud unreachable (${ctx.lastError || 'network:other'}). Will retry later.`);
        ctx.exitCode = 1;
      }
    }
    return ctx;
  } catch {
    ctx.skipped = true;
    if (!background) {
      console.log('Sync failed unexpectedly. Local records are safe.');
      ctx.exitCode = 1;
    }
    return ctx;
  } finally {
    lock?.release();
  }
}

/* ------------------------------------------------------------------ */
/* Triggering and status                                               */
/* ------------------------------------------------------------------ */

/**
 * Starts a short-lived detached `anchor sync --background` process and returns at once.
 * Not a daemon: the child exits when the queue is empty or a stop condition is hit.
 */
export function requestBackgroundSync(): void {
  try {
    const config = getConfig();
    if (!config.apiKey) {
      return;
    }
    if (process.env.CI === 'true' || process.env.ANCHOR_NO_BACKGROUND_SYNC === '1') {
      return;
    }

    const state = stateSnapshot();
    if (state.blocked) {
      return;
    }
    const nextAt = state.next_attempt_at ? Date.parse(String(state.next_attempt_at)) : 0;
    if (nextAt && nextAt > Date.now()) {
      return;
    }
    if (isLockHeld()) {
      return;
    }

    const bin = process.argv[1];
    if (!bin) {
      return;
    }
    const child = spawn(process.execPath, [bin, 'sync', '--background'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: process.env,
    });
    child.on('error', () => {});
    child.unref();
  } catch {
    // Never let sync scheduling affect the calling command.
  }
}

/** Links landed commits, keeps local-only intent on those links, then schedules a sync. */
export async function linkPendingCommitsThenSync(): Promise<void> {
  await linkPendingCommits();
  try {
    propagateLocalOnly();
  } catch {}
  requestBackgroundSync();
}

export function recordSyncStatusLine(): string | null {
  try {
    const blocked = String(stateSnapshot().blocked || '');
    if (!blocked) {
      return null;
    }
    if (blocked.startsWith('rejected:')) {
      const code = blocked.slice('rejected:'.length);
      return `Cloud sync paused: the server rejected a record (${code}). Run \`anchor sync --status\`.`;
    }
    switch (blocked) {
      case 'chain_divergence':
        return 'Cloud sync paused: chain divergence. Run `anchor sync --status`.';
      case 'upgrade_required':
        return 'Cloud sync paused: upgrade the AnchorGit CLI, then run `anchor sync`.';
      case 'auth':
        return 'Cloud sync paused: API key rejected. Run `anchor pair <api-key>`.';
      case 'forbidden':
        return 'Cloud sync paused: this workstation is not authorized. Re-pair, then run `anchor sync`.';
      case 'unsupported':
        return 'Cloud sync paused: the server does not support hash links yet. Run `anchor sync` later.';
      default:
        return `Cloud sync paused (${blocked}). Run \`anchor sync --status\`.`;
    }
  } catch {
    return null;
  }
}

let cloudStatusCache: {
  localOnly: Set<string>;
  indexByHash: Map<string, number>;
  headIndex: number;
  paired: boolean;
} | null = null;

/** Per-record label for `anchor log`. Uses the cached server head, so it never hits the network. */
export function recordCloudStatus(recordHash: string): string {
  try {
    if (!cloudStatusCache) {
      const config = getConfig();
      const hashed = readLedger().filter((r) => Boolean(rec(r).record_hash));
      const indexByHash = new Map<string, number>();
      hashed.forEach((r, i) => indexByHash.set(hashOf(r), i));
      const serverHead = String(stateSnapshot().server_head || '');
      let headIndex = -1;
      if (serverHead && serverHead !== 'GENESIS') {
        headIndex = indexByHash.get(serverHead) ?? -1;
      }
      cloudStatusCache = {
        localOnly: localOnlySet(),
        indexByHash,
        headIndex,
        paired: Boolean(config.apiKey),
      };
    }

    const { localOnly, indexByHash, headIndex, paired } = cloudStatusCache;
    if (!paired) {
      return 'local only (not paired)';
    }
    const idx = indexByHash.get(recordHash);
    const sent = idx !== undefined && idx <= headIndex;
    if (localOnly.has(recordHash)) {
      return sent ? 'hash link only (sent)' : 'hash link only (pending)';
    }
    return sent ? 'synced' : 'pending';
  } catch {
    return 'unknown';
  }
}
