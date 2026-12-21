import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getAnchorDir } from './config.js';

export type SyncBlocked =
  | 'chain_divergence'
  | 'upgrade_required'
  | 'auth'
  | 'forbidden'
  | 'unsupported'
  | `rejected:${string}`;

export interface SyncState {
  local_only: string[];
  blocked: SyncBlocked | null;
  next_attempt_at: string | null;
  backoff_ms: number;
  rejected_record: string | null;
  last_error: string | null;
  last_attempt_at: string | null;
  /** Last observed server chain head (cache only). */
  server_head?: string;
}

const DEFAULT_STATE: SyncState = {
  local_only: [],
  blocked: null,
  next_attempt_at: null,
  backoff_ms: 0,
  rejected_record: null,
  last_error: null,
  last_attempt_at: null,
};

export function getSyncStateFile(): string {
  return path.join(getAnchorDir(), 'sync-state.json');
}

export function getSyncLockDir(): string {
  return path.join(getAnchorDir(), 'sync.lock');
}

export function readSyncState(): SyncState {
  const file = getSyncStateFile();
  if (!fs.existsSync(file)) {
    return { ...DEFAULT_STATE, local_only: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
    return {
      local_only: Array.isArray(parsed.local_only) ? parsed.local_only.filter((h: unknown) => typeof h === 'string') : [],
      blocked: parsed.blocked ?? null,
      next_attempt_at: parsed.next_attempt_at ?? null,
      backoff_ms: typeof parsed.backoff_ms === 'number' ? parsed.backoff_ms : 0,
      rejected_record: typeof parsed.rejected_record === 'string' ? parsed.rejected_record : null,
      last_error: typeof parsed.last_error === 'string' ? parsed.last_error : null,
      last_attempt_at: typeof parsed.last_attempt_at === 'string' ? parsed.last_attempt_at : null,
      ...(typeof parsed.server_head === 'string' ? { server_head: parsed.server_head } : {}),
    };
  } catch {
    return { ...DEFAULT_STATE, local_only: [] };
  }
}

export function writeSyncState(next: SyncState): void {
  const dir = getAnchorDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const file = getSyncStateFile();
  const tmp = path.join(
    dir,
    `sync-state.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`
  );
  const payload: SyncState = {
    local_only: next.local_only,
    blocked: next.blocked,
    next_attempt_at: next.next_attempt_at,
    backoff_ms: typeof next.backoff_ms === 'number' ? next.backoff_ms : 0,
    rejected_record: next.rejected_record ?? null,
    last_error: typeof next.last_error === 'string' ? next.last_error : null,
    last_attempt_at: typeof next.last_attempt_at === 'string' ? next.last_attempt_at : null,
    ...(typeof next.server_head === 'string' ? { server_head: next.server_head } : {}),
  };
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf-8', mode: 0o600 });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {}
}

export function updateSyncState(patch: Partial<SyncState>): SyncState {
  const current = readSyncState();
  const next: SyncState = {
    ...current,
    ...patch,
    local_only: patch.local_only ?? current.local_only,
  };
  writeSyncState(next);
  return next;
}

export function markLocalOnly(hashes: string[]): void {
  const current = readSyncState();
  const set = new Set(current.local_only);
  for (const h of hashes) {
    set.add(h);
  }
  updateSyncState({ local_only: [...set] });
}

export function localOnlySet(): Set<string> {
  return new Set(readSyncState().local_only);
}
