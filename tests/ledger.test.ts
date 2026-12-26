import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  computeRecordHash,
  verifyLedgerChain,
  getResolvedDecisions,
  DecisionRecord,
  CommitLinkRecord,
  LedgerRecord,
} from '../src/core/ledger.js';

describe('Ledger Hash-Chain and Append-Only Commit Linking', () => {
  const testDir = path.join(os.tmpdir(), `anchor-test-ledger-${Date.now()}`);

  beforeEach(() => {
    fs.mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  function createDecision(id: string, parentHash: string, summary: string, patchId?: string): DecisionRecord {
    const raw: Omit<DecisionRecord, 'record_hash'> = {
      record_type: 'decision',
      id,
      workstation_guid: 'test-guid-12345',
      timestamp: new Date().toISOString(),
      decision_summary: summary,
      category: 'architecture',
      commit_sha: 'uncommitted',
      base_commit_sha: '7f97135c5cc93b9016ebd408a621519b4a312fb8',
      patch_id: patchId || 'bc17331add46b4dc94d1e296ccad8fc7e4d6f847',
      branch: 'main',
      lines_added: 10,
      lines_deleted: 2,
      diff_sha256: '936a849f40f174bc4c28202ecfd37563337148d15c484577649d38d90980efd8',
      affected_files: ['src/core/crypto.ts'],
      deliberation_seconds: 60,
      deliberation_source: 'cli_user_declared',
      key_storage: 'keychain',
      parent_record_hash: parentHash,
      ed25519_signature: 'sig-test-mock',
    };
    const hash = computeRecordHash(raw as DecisionRecord);
    return {
      ...raw,
      record_hash: hash,
    };
  }

  function createCommitLink(
    id: string,
    parentHash: string,
    targetDecisionId: string,
    targetPatchId: string,
    commitSha: string
  ): CommitLinkRecord {
    const raw: Omit<CommitLinkRecord, 'record_hash'> = {
      record_type: 'commit_link',
      id,
      workstation_guid: 'test-guid-12345',
      timestamp: new Date().toISOString(),
      target_decision_id: targetDecisionId,
      target_patch_id: targetPatchId,
      commit_sha: commitSha,
      base_commit_sha: '7f97135c5cc93b9016ebd408a621519b4a312fb8',
      key_storage: 'keychain',
      parent_record_hash: parentHash,
      ed25519_signature: 'sig-link-mock',
    };
    const hash = computeRecordHash(raw as CommitLinkRecord);
    return {
      ...raw,
      record_hash: hash,
    };
  }

  it('verifies a valid hash-chain starting from GENESIS', () => {
    const r1 = createDecision('1', 'GENESIS', 'First architectural decision');
    const r2 = createDecision('2', r1.record_hash, 'Second decision linked to first');
    const r3 = createDecision('3', r2.record_hash, 'Third decision linked to second');

    const chain = [r1, r2, r3];
    const status = verifyLedgerChain(chain);
    expect(status.valid).toBe(true);
  });

  it('preserves decision immutability when appending a commit_link record', () => {
    const d1 = createDecision('dec-1', 'GENESIS', 'Uncommitted trade-off', 'patch-abc-123');
    expect(d1.commit_sha).toBe('uncommitted');

    // Subsequent commit lands in git -> append signed link record
    const l1 = createCommitLink('link-1', d1.record_hash, 'dec-1', 'patch-abc-123', 'abcd1234ef5678');

    const chain: LedgerRecord[] = [d1, l1];

    // 1. Both records form an unbroken, valid hash-chain
    const status = verifyLedgerChain(chain);
    expect(status.valid).toBe(true);

    // 2. The original decision record was NEVER mutated
    expect(chain[0].commit_sha).toBe('uncommitted');
    expect((chain[0] as DecisionRecord).ed25519_signature).toBe('sig-test-mock');

    // 3. getResolvedDecisions projects the link onto the view
    const resolved = getResolvedDecisions(chain);
    expect(resolved).toHaveLength(1);
    expect(resolved[0].id).toBe('dec-1');
    expect(resolved[0].commit_sha).toBe('uncommitted'); // immutable underlying record preserved
    expect(resolved[0].resolved_commit_sha).toBe('abcd1234ef5678'); // projected resolved SHA
    expect(resolved[0].is_linked_post_commit).toBe(true);
  });

  it('detects tampering when an internal record summary is modified', () => {
    const r1 = createDecision('1', 'GENESIS', 'Legitimate initial decision');
    const r2 = createDecision('2', r1.record_hash, 'Legitimate second decision');
    const r3 = createDecision('3', r2.record_hash, 'Legitimate third decision');

    const chain = [r1, r2, r3];

    // Tamper with r2
    chain[1] = {
      ...chain[1],
      decision_summary: 'Attacker modified this summary!',
    };

    const status = verifyLedgerChain(chain);
    expect(status.valid).toBe(false);
    expect(status.brokenIndex).toBe(1);
    expect(status.reason).toContain('Tampered record at index 1');
  });

  it('detects tampering when an entry is deleted from the chain', () => {
    const r1 = createDecision('1', 'GENESIS', 'First');
    const r2 = createDecision('2', r1.record_hash, 'Second');
    const r3 = createDecision('3', r2.record_hash, 'Third');

    const chain = [r1, r3];

    const status = verifyLedgerChain(chain);
    expect(status.valid).toBe(false);
    expect(status.brokenIndex).toBe(1);
    expect(status.reason).toContain('Broken chain at index 1');
  });
});
