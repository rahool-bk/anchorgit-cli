import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { handleContext, queryContext } from '../src/commands/context.js';
import type { LedgerRecord } from '../src/core/ledger.js';

describe('anchor context', () => {
  let tmpHome: string;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'anchor-context-test-'));
    process.env.ANCHOR_HOME = tmpHome;
  });

  afterEach(() => {
    delete process.env.ANCHOR_HOME;
    vi.restoreAllMocks();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  function writeLedger(records: unknown[]): void {
    const dir = path.join(tmpHome);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'ledger.json'), JSON.stringify(records), 'utf-8');
  }

  function makeDecision(
    id: string,
    timestamp: string,
    summary: string,
    files: string[],
    commitSha = 'uncommitted',
    category = 'architecture'
  ): LedgerRecord {
    return {
      record_type: 'decision',
      id,
      workstation_guid: 'ws-guid-1',
      timestamp,
      decision_summary: summary,
      category,
      commit_sha: commitSha,
      branch: 'main',
      lines_added: 10,
      lines_deleted: 2,
      diff_sha256: 'a'.repeat(64),
      affected_files: files,
      deliberation_seconds: 30,
      deliberation_source: 'cli_user_declared',
      key_storage: 'keychain',
      parent_record_hash: 'GENESIS',
      record_hash: 'b'.repeat(64),
      ed25519_signature: 'sig',
    };
  }

  it('matches exact file path and normalizes Windows/relative slashes', () => {
    const records: LedgerRecord[] = [
      makeDecision('d1', '2026-12-01T10:00:00Z', 'Older auth change', ['src/auth/session.ts'], 'abc1234567890'),
      makeDecision('d2', '2026-12-02T10:00:00Z', 'DB change', ['src\\db\\pool.ts'], 'def5678901234'),
    ];

    const res = queryContext('./src/db/pool.ts', {}, records);
    expect(res).toHaveLength(1);
    expect(res[0].summary).toBe('DB change');
    expect(res[0].commit_sha).toBe('def5678');
    expect(res[0].source).toBe('declared');
    expect(res[0].matched_files).toEqual(['src\\db\\pool.ts']);
  });

  it('matches directory prefix without matching sibling prefix', () => {
    const records: LedgerRecord[] = [
      makeDecision('d1', '2026-12-01T10:00:00Z', 'Core ledger', ['src/core/ledger.ts']),
      makeDecision('d2', '2026-12-02T10:00:00Z', 'Core extra', ['src/core_extra/other.ts']),
    ];

    const res = queryContext('src/core/', {}, records);
    expect(res).toHaveLength(1);
    expect(res[0].summary).toBe('Core ledger');
    expect(res[0].matched_files).toEqual(['src/core/ledger.ts']);
  });

  it('prints "No decisions found for <path>" when nothing matches', async () => {
    writeLedger([makeDecision('d1', '2026-12-01T10:00:00Z', 'Some change', ['src/a.ts'])]);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await handleContext('src/nonexistent.ts');
    expect(logSpy).toHaveBeenCalledWith('No decisions found for src/nonexistent.ts');
  });

  it('outputs expected --json shape and respects --limit and --since', async () => {
    const records: LedgerRecord[] = [];
    for (let i = 1; i <= 12; i++) {
      const day = String(i).padStart(2, '0');
      records.push(
        makeDecision(`d-${i}`, `2026-12-${day}T10:00:00Z`, `Decision ${i}`, ['src/app.ts'], `111111${i}`)
      );
    }
    writeLedger(records);

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await handleContext('src/app.ts', { limit: '3', since: '2026-12-05', json: true });

    const output = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(output).toHaveLength(3);
    expect(output[0]).toEqual({
      date: '2026-12-12T10:00:00Z',
      category: 'architecture',
      summary: 'Decision 12',
      source: 'declared',
      commit_sha: '1111111',
      matched_files: ['src/app.ts'],
    });
  });

  it('excludes commit_link and opaque records while resolving landed commit SHA', () => {
    const records = [
      makeDecision('d1', '2026-12-01T10:00:00Z', 'Uncommitted decision', ['src/a.ts'], 'uncommitted'),
      {
        record_type: 'commit_link',
        id: 'l1',
        workstation_guid: 'ws-guid-1',
        timestamp: '2026-12-02T10:00:00Z',
        target_decision_id: 'd1',
        target_patch_id: 'patch-1',
        commit_sha: '999888777666555',
        key_storage: 'keychain',
        parent_record_hash: 'b'.repeat(64),
        record_hash: 'c'.repeat(64),
        ed25519_signature: 'sig',
      },
      {
        record_type: 'opaque',
        id: 'o1',
        workstation_guid: 'ws-guid-1',
        timestamp: '2026-12-03T10:00:00Z',
        decision_summary: 'Should never appear',
        affected_files: ['src/a.ts'],
        key_storage: 'keychain',
        parent_record_hash: 'c'.repeat(64),
        record_hash: 'd'.repeat(64),
      },
    ] as unknown as LedgerRecord[];

    const res = queryContext(undefined, {}, records);
    expect(res).toHaveLength(1);
    expect(res[0].summary).toBe('Uncommitted decision');
    expect(res[0].commit_sha).toBe('9998887');
  });

  it('runs local CLI context under 300ms and exits 0', () => {
    writeLedger([makeDecision('d1', '2026-12-01T10:00:00Z', 'Fast context check', ['src/a.ts'], 'abc1234')]);
    execFileSync('npm', ['run', 'build'], {
      cwd: path.resolve(__dirname, '..'),
      stdio: 'pipe',
    });

    const binPath = path.resolve(__dirname, '../bin/anchor.js');
    const start = performance.now();
    const out = execFileSync(process.execPath, [binPath, 'context', 'src/a.ts', '--json'], {
      env: { ...process.env, ANCHOR_HOME: tmpHome },
      encoding: 'utf-8',
      stdio: 'pipe',
    });
    const elapsed = performance.now() - start;

    expect(elapsed).toBeLessThan(300);
    const parsed = JSON.parse(out);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].summary).toBe('Fast context check');
  });
});
