import fs from 'node:fs';
import path from 'node:path';
import crypto, { randomUUID } from 'node:crypto';
import { findCommitByPatchId } from './git.js';
import { computeJsonSha256, signPayload, canonicalizeJson } from './crypto.js';
import { getAnchorDir, getConfig, KeyStorageType } from './config.js';

export interface BaseLedgerRecord {
  id: string;
  workstation_guid: string;
  timestamp: string;
  key_storage: KeyStorageType;
  parent_record_hash: string;
  record_hash: string;
  ed25519_signature?: string;
  hmac_signature?: string;
}

export interface DecisionRecord extends BaseLedgerRecord {
  record_type?: 'decision';
  decision_summary: string;
  category: string;
  commit_sha: string;
  base_commit_sha?: string;
  patch_id?: string;
  branch: string;
  lines_added: number;
  lines_deleted: number;
  diff_sha256: string;
  affected_files: string[];
  deliberation_seconds: number;
  deliberation_source: string;
}

/**
 * An append-only link record that binds a previously notarized uncommitted
 * decision/patch to a landed Git commit SHA without mutating historical records.
 */
export interface CommitLinkRecord extends BaseLedgerRecord {
  record_type: 'commit_link';
  target_decision_id: string;
  target_patch_id: string;
  commit_sha: string;
  base_commit_sha?: string;
}

export type LedgerRecord = DecisionRecord | CommitLinkRecord;

export type NewLedgerRecordInput =
  | (Omit<DecisionRecord, 'parent_record_hash' | 'record_hash' | 'ed25519_signature'> & { record_type?: 'decision' })
  | (Omit<CommitLinkRecord, 'parent_record_hash' | 'record_hash' | 'ed25519_signature'> & { record_type: 'commit_link' });

export interface ResolvedDecision extends DecisionRecord {
  /** The final commit SHA (either landed from a link record, or original if committed at decision time). */
  resolved_commit_sha: string;
  /** Whether the decision was linked via a subsequent append-only CommitLinkRecord. */
  is_linked_post_commit?: boolean;
}

export function getLedgerDir(): string {
  return getAnchorDir();
}

export function getLedgerFile(): string {
  return path.join(getLedgerDir(), 'ledger.json');
}

export const LEDGER_DIR = getLedgerDir();
export const LEDGER_FILE = getLedgerFile();
function getLockDir(): string {
  return path.join(getLedgerDir(), 'ledger.lock');
}

/**
 * Extracts the canonical signable/hashable fields of a record (excluding record_hash and signatures).
 */
export function extractCanonicalPayload(record: LedgerRecord): Record<string, any> {
  const { record_hash, ed25519_signature, hmac_signature, ...canonical } = record as any;
  return canonical;
}

/**
 * Computes a SHA-256 checksum over the RFC 8785 canonical representation of a ledger entry.
 */
export function computeRecordHash(record: Omit<LedgerRecord, 'record_hash'>): string {
  const canonical = extractCanonicalPayload(record as LedgerRecord);
  return computeJsonSha256(canonical);
}

/**
 * Validates the cryptographic integrity of the ledger's hash chain.
 */
export function verifyLedgerChain(records: LedgerRecord[]): {
  valid: boolean;
  brokenIndex?: number;
  reason?: string;
} {
  if (!Array.isArray(records) || records.length === 0) {
    return { valid: true };
  }

  let expectedParent = 'GENESIS';

  for (let i = 0; i < records.length; i++) {
    const record = records[i];

    // For legacy entries that didn't have hash chaining, skip chain assertion
    if (!record.record_hash) {
      continue;
    }

    if (record.parent_record_hash !== expectedParent) {
      return {
        valid: false,
        brokenIndex: i,
        reason: `Broken chain at index ${i}: parent_record_hash is '${record.parent_record_hash}', expected '${expectedParent}'`,
      };
    }

    // Verify hash
    const computed = computeRecordHash(record);
    // Also support legacy :: format for existing records during migration
    if (record.record_hash !== computed) {
      // Check legacy hash format fallback
      const legacyCanonical = [
        expectedParent,
        record.id,
        record.workstation_guid,
        record.timestamp,
        (record as any).decision_summary,
        (record as any).category,
        (record as any).commit_sha,
        (record as any).base_commit_sha || '',
        (record as any).patch_id || '',
        (record as any).branch,
        (record as any).lines_added,
        (record as any).lines_deleted,
        (record as any).diff_sha256,
        ((record as any).affected_files || []).join(','),
        (record as any).deliberation_seconds,
        (record as any).deliberation_source,
        record.ed25519_signature || record.hmac_signature || '',
      ].join('::');
      const legacyHash = crypto.createHash('sha256').update(legacyCanonical, 'utf-8').digest('hex');

      if (record.record_hash !== legacyHash) {
        return {
          valid: false,
          brokenIndex: i,
          reason: `Tampered record at index ${i}: stored hash '${record.record_hash}' does not match computed '${computed}'`,
        };
      }
    }

    expectedParent = record.record_hash;
  }

  return { valid: true };
}

/**
 * Acquires a cross-process lock using atomic filesystem mkdir.
 * Stale locks older than maxAgeMs are automatically reclaimed.
 */
async function acquireLock(maxAgeMs = 5000, timeoutMs = 4000): Promise<() => void> {
  const start = Date.now();

  while (Date.now() - start < timeoutMs) {
    try {
      const lockDir = getLockDir();
      fs.mkdirSync(lockDir);
      const lockMeta = path.join(lockDir, 'meta.json');
      fs.writeFileSync(lockMeta, JSON.stringify({ pid: process.pid, time: Date.now() }));

      return () => {
        try {
          fs.rmSync(lockDir, { recursive: true, force: true });
        } catch {}
      };
    } catch (err: any) {
      if (err.code === 'EEXIST') {
        try {
          const lockDir = getLockDir();
          const lockMeta = path.join(lockDir, 'meta.json');
          if (fs.existsSync(lockMeta)) {
            const data = JSON.parse(fs.readFileSync(lockMeta, 'utf-8'));
            if (Date.now() - data.time > maxAgeMs) {
              fs.rmSync(lockDir, { recursive: true, force: true });
              continue;
            }
          }
        } catch {}

        await new Promise((resolve) => setTimeout(resolve, 50));
      } else {
        throw err;
      }
    }
  }

  throw new Error(`Timeout acquiring ledger lock after ${timeoutMs}ms.`);
}

/**
 * Reads all entries from the local ledger file safely.
 */
export function readLedger(): LedgerRecord[] {
  const ledgerFile = getLedgerFile();
  if (!fs.existsSync(ledgerFile)) {
    return [];
  }

  try {
    const raw = fs.readFileSync(ledgerFile, 'utf-8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Atomically writes records to the ledger file using a temporary file and rename.
 */
export function writeLedgerAtomic(records: LedgerRecord[]): void {
  const ledgerDir = getLedgerDir();
  const ledgerFile = getLedgerFile();
  if (!fs.existsSync(ledgerDir)) {
    fs.mkdirSync(ledgerDir, { recursive: true, mode: 0o700 });
  }

  const tmpFile = path.join(
    ledgerDir,
    `ledger.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`
  );

  fs.writeFileSync(tmpFile, JSON.stringify(records, null, 2), {
    encoding: 'utf-8',
    mode: 0o600,
  });
  fs.renameSync(tmpFile, ledgerFile);
  try {
    fs.chmodSync(ledgerFile, 0o600);
  } catch {}
}

/**
 * Appends a new record to the ledger under cross-process locking, computes the
 * next hash in the tamper-evident hash chain, signs it, and writes atomically.
 */
export async function appendToLedger(
  entry: NewLedgerRecordInput,
  explicitPrivateKeyHex?: string
): Promise<LedgerRecord> {
  const release = await acquireLock();

  try {
    const records = readLedger();

    // Determine parent hash from the latest record that has a record_hash
    let parentHash = 'GENESIS';
    for (let i = records.length - 1; i >= 0; i--) {
      if (records[i].record_hash) {
        parentHash = records[i].record_hash;
        break;
      }
    }

    const recordWithParent = {
      ...entry,
      parent_record_hash: parentHash,
    };

    // 1. Sign canonical payload (covers parent_record_hash and all fields)
    const ed25519_signature = await signPayload(recordWithParent, explicitPrivateKeyHex);

    // 2. Compute record hash over canonical fields
    const recordHash = computeRecordHash(recordWithParent as LedgerRecord);

    const fullRecord: LedgerRecord = {
      ...recordWithParent,
      ed25519_signature,
      record_hash: recordHash,
    } as LedgerRecord;

    records.push(fullRecord);
    writeLedgerAtomic(records);

    return fullRecord;
  } finally {
    release();
  }
}

/**
 * Reads all decisions from the ledger and projects any subsequent `commit_link`
 * records onto them without mutating the underlying immutable records.
 */
export function getResolvedDecisions(records: LedgerRecord[]): ResolvedDecision[] {
  // Collect all commit_link records mapped by target_decision_id
  const linkMap = new Map<string, CommitLinkRecord>();
  for (const r of records) {
    if (r.record_type === 'commit_link') {
      linkMap.set(r.target_decision_id, r);
    }
  }

  const resolved: ResolvedDecision[] = [];

  for (const r of records) {
    // Only return decisions (exclude commit_link and opaque records)
    if (r.record_type === 'commit_link' || (r as { record_type?: string }).record_type === 'opaque') {
      continue;
    }

    const decision = r as DecisionRecord;
    const link = linkMap.get(decision.id);

    if (link) {
      resolved.push({
        ...decision,
        resolved_commit_sha: link.commit_sha,
        is_linked_post_commit: true,
      });
    } else {
      resolved.push({
        ...decision,
        resolved_commit_sha: decision.commit_sha,
        is_linked_post_commit: false,
      });
    }
  }

  return resolved;
}

/**
 * Checks for any uncommitted records whose patch_id now matches an existing git commit,
 * and appends a signed `commit_link` record without mutating past records.
 *
 * Returns the count of newly appended link records.
 */
export async function linkPendingCommits(explicitPrivateKeyHex?: string): Promise<number> {
  const records = readLedger();

  // Find target decision IDs that already have a link record
  const existingLinkedIds = new Set<string>();
  for (const r of records) {
    if (r.record_type === 'commit_link') {
      existingLinkedIds.add(r.target_decision_id);
    }
  }

  let appendedCount = 0;

  for (const record of records) {
    if (record.record_type === 'commit_link') continue;

    const decision = record as DecisionRecord;
    if (
      decision.commit_sha === 'uncommitted' &&
      decision.patch_id &&
      !existingLinkedIds.has(decision.id)
    ) {
      const landedSha = findCommitByPatchId(decision.patch_id);
      if (landedSha) {
        const config = getConfig();

        // Append a new signed commit_link record (immutable forward event)
        await appendToLedger(
          {
            record_type: 'commit_link',
            id: randomUUID(),
            workstation_guid: decision.workstation_guid,
            timestamp: new Date().toISOString(),
            target_decision_id: decision.id,
            target_patch_id: decision.patch_id,
            commit_sha: landedSha,
            base_commit_sha: decision.base_commit_sha,
            key_storage: config.keyStorage || 'file',
          },
          explicitPrivateKeyHex
        );

        existingLinkedIds.add(decision.id);
        appendedCount++;
      }
    }
  }

  return appendedCount;
}
