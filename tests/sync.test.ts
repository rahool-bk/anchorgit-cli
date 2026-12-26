import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { classifyNetworkError, getChainHead } from '../src/api/client.js';
import { getConfig, saveConfig } from '../src/core/config.js';
import { generateWorkstationKeypair, verifySignature } from '../src/core/crypto.js';
import {
  computeRecordHash,
  writeLedgerAtomic,
  type CommitLinkRecord,
  type DecisionRecord,
  type LedgerRecord,
} from '../src/core/ledger.js';
import { readSyncState, updateSyncState, getSyncLockDir, getSyncStateFile } from '../src/core/sync-state.js';
import {
  buildStubBatch,
  groupPending,
  pendingAfterHead,
  propagateLocalOnly,
  runSyncQueue,
  SYNC_LOCK_STALE_MS,
  type ChainStubsBatch,
  type PendingGroup,
} from '../src/core/sync.js';
import { pairErrorMessage, handlePair } from '../src/commands/pair.js';
import { handleWhoami } from '../src/commands/whoami.js';
import { handleSync } from '../src/commands/sync.js';

function createTestKeypair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return {
    privateKeyHex: (privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer).toString('hex'),
    publicKeyHex: (publicKey.export({ type: 'spki', format: 'der' }) as Buffer).toString('hex'),
  };
}

function signTestRecord(
  raw: Omit<DecisionRecord, 'record_hash' | 'ed25519_signature'> | Omit<CommitLinkRecord, 'record_hash' | 'ed25519_signature'>,
  privateKeyHex: string
): LedgerRecord {
  const priv = crypto.createPrivateKey({ key: Buffer.from(privateKeyHex, 'hex'), format: 'der', type: 'pkcs8' });
  const canonical = JSON.stringify(sortKeys(raw));
  const ed25519_signature = crypto.sign(null, Buffer.from(canonical, 'utf-8'), priv).toString('base64url');
  const record_hash = computeRecordHash(raw as LedgerRecord);
  return { ...raw, ed25519_signature, record_hash } as LedgerRecord;
}

function sortKeys(v: unknown): unknown {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(sortKeys);
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(v as Record<string, unknown>).sort()) {
    const val = (v as Record<string, unknown>)[k];
    if (val !== undefined) out[k] = sortKeys(val);
  }
  return out;
}

function hashedDecision(id: string, parent: string, privateKeyHex?: string): DecisionRecord {
  const raw = {
    record_type: 'decision' as const,
    id,
    workstation_guid: 'guid-test-1234567890abcdef1234',
    timestamp: '2026-12-05T10:00:00.000Z',
    decision_summary: `SECRET_SUMMARY_${id}`,
    category: 'architecture',
    commit_sha: 'uncommitted',
    base_commit_sha: '0000000000000000000000000000000000000000',
    patch_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    branch: 'main',
    lines_added: 1,
    lines_deleted: 0,
    diff_sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    affected_files: ['secret/internal/path.ts'],
    deliberation_seconds: 1,
    deliberation_source: 'cli_user_declared',
    key_storage: 'file' as const,
    parent_record_hash: parent,
  };
  if (privateKeyHex) {
    return signTestRecord(raw, privateKeyHex) as DecisionRecord;
  }
  const record_hash = computeRecordHash(raw as LedgerRecord);
  return { ...raw, ed25519_signature: 'SIG_TEST_PLACEHOLDER', record_hash };
}

function hashedCommitLink(
  id: string,
  parent: string,
  targetDecisionId: string,
  privateKeyHex?: string
): CommitLinkRecord {
  const raw = {
    record_type: 'commit_link' as const,
    id,
    workstation_guid: 'guid-test-1234567890abcdef1234',
    timestamp: '2026-12-05T10:05:00.000Z',
    target_decision_id: targetDecisionId,
    target_patch_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    commit_sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    base_commit_sha: '0000000000000000000000000000000000000000',
    key_storage: 'file' as const,
    parent_record_hash: parent,
  };
  if (privateKeyHex) {
    return signTestRecord(raw, privateKeyHex) as CommitLinkRecord;
  }
  const record_hash = computeRecordHash(raw as LedgerRecord);
  return { ...raw, ed25519_signature: 'SIG_LINK_PLACEHOLDER', record_hash };
}

function chainOf(n: number, privateKeyHex?: string): DecisionRecord[] {
  const records: DecisionRecord[] = [];
  let parent = 'GENESIS';
  for (let i = 0; i < n; i++) {
    const rec = hashedDecision(`id-${i}`, parent, privateKeyHex);
    records.push(rec);
    parent = rec.record_hash;
  }
  return records;
}

interface MockServer {
  url: string;
  requests: Array<{ method: string; url: string; body: Record<string, unknown>; headers: http.IncomingHttpHeaders }>;
  close: () => Promise<void>;
}

async function startMockServer(
  handler: (
    req: { method: string; url: string; body: Record<string, unknown>; headers: http.IncomingHttpHeaders },
    res: http.ServerResponse
  ) => void | Promise<void>
): Promise<MockServer> {
  const requests: MockServer['requests'] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      let body: Record<string, unknown> = {};
      try {
        const text = Buffer.concat(chunks).toString('utf-8');
        if (text) body = JSON.parse(text);
      } catch {}
      const entry = { method: req.method || 'GET', url: req.url || '/', body, headers: req.headers };
      requests.push(entry);
      await handler(entry, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

let tmpAnchorHome: string;
let savedEnv: Record<string, string | undefined>;
let servers: MockServer[] = [];

beforeEach(() => {
  tmpAnchorHome = fs.mkdtempSync(path.join(os.tmpdir(), 'anchor-sync-test-'));
  savedEnv = {
    ANCHOR_HOME: process.env.ANCHOR_HOME,
    ANCHOR_NO_BACKGROUND_SYNC: process.env.ANCHOR_NO_BACKGROUND_SYNC,
    ANCHOR_NO_KEYCHAIN: process.env.ANCHOR_NO_KEYCHAIN,
    ANCHORGIT_API_URL: process.env.ANCHORGIT_API_URL,
  };
  process.env.ANCHOR_HOME = tmpAnchorHome;
  process.env.ANCHOR_NO_BACKGROUND_SYNC = '1';
  process.env.ANCHOR_NO_KEYCHAIN = '1';
});

afterEach(async () => {
  for (const s of servers) {
    await s.close();
  }
  servers = [];
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmpAnchorHome, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('pendingAfterHead & groupPending & propagateLocalOnly', () => {
  it('GENESIS returns all; known head returns tail; unknown head returns missing_head', () => {
    const records = chainOf(5);
    expect(pendingAfterHead(records, 'GENESIS')).toEqual(records);
    expect(pendingAfterHead(records, records[1].record_hash)).toEqual(records.slice(2));
    expect(pendingAfterHead(records, 'deadbeef'.repeat(8))).toBe('missing_head');
  });

  it('batches [full, local, local, full, local] and marks commit_link of local-only target as stub', () => {
    const records = chainOf(5);
    const localOnly = new Set([records[1].record_hash, records[2].record_hash, records[4].record_hash]);
    const groups = groupPending(records, localOnly);
    expect(
      groups.map((g: PendingGroup) => (g.kind === 'full' ? 'full' : `stubs(${g.records.length})`))
    ).toEqual(['full', 'stubs(2)', 'full', 'stubs(1)']);

    const link = hashedCommitLink('link-1', records[4].record_hash, records[1].id);
    const all = [...records, link];
    const groupsWithLink = groupPending([link], new Set([records[1].record_hash]), all);
    expect(groupsWithLink).toHaveLength(1);
    expect(groupsWithLink[0].kind).toBe('stubs');
    expect(groupsWithLink[0].records[0].record_hash).toBe(link.record_hash);
  });

  it('propagateLocalOnly marks commit_links whose target decision is local-only', () => {
    const d0 = hashedDecision('dec-0', 'GENESIS');
    const link = hashedCommitLink('link-0', d0.record_hash, 'dec-0');
    writeLedgerAtomic([d0, link]);
    fs.writeFileSync(
      getSyncStateFile(),
      JSON.stringify({ local_only: [d0.record_hash], blocked: null, next_attempt_at: null, backoff_ms: 0, rejected_record: null }),
      'utf-8'
    );
    propagateLocalOnly();
    const state = readSyncState();
    expect(state.local_only).toContain(link.record_hash);
  });
});

describe('buildStubBatch & shared v2 vectors', () => {
  it('signs stub batch that verifies with public key and breaks if tampered', async () => {
    const kp = createTestKeypair();
    saveConfig({ privateKeyHex: kp.privateKeyHex, publicKeyHex: kp.publicKeyHex, keyStorage: 'file' });
    const records = chainOf(2, kp.privateKeyHex);
    const batch: ChainStubsBatch = await buildStubBatch(records, 'ws-guid-1', 'file');
    const { record_hash: _rh, ed25519_signature, ...signable } = batch;
    expect(verifySignature(signable, ed25519_signature!, kp.publicKeyHex)).toBe(true);

    const tampered = { ...signable, stubs: [{ ...signable.stubs[0], record_hash: '0'.repeat(64) }] };
    expect(verifySignature(tampered, ed25519_signature!, kp.publicKeyHex)).toBe(false);
  });

  it('verifies chain_stubs vector in test/fixtures/files/vectors/v2.json', () => {
    const vectorPath = path.resolve(__dirname, '../test/fixtures/files/vectors/v2.json');
    const vectors = JSON.parse(fs.readFileSync(vectorPath, 'utf-8')) as Array<Record<string, any>>;
    const stubVector = vectors.find((v) => v.name === 'valid_chain_stubs');
    expect(stubVector).toBeDefined();
    expect(verifySignature(stubVector!.record, stubVector!.ed25519_signature, stubVector!.public_key_hex)).toBe(true);
    expect(computeRecordHash(stubVector!.record)).toBe(stubVector!.record_hash);
  });
});

describe('runSyncQueue HTTP outcomes, locking, and security invariants', () => {
  function setupPaired(url: string, kp = createTestKeypair()) {
    saveConfig({
      apiKey: 'SECRET_API_KEY_12345',
      apiUrl: url,
      username: 'tester',
      workstationGuid: 'guid-test-1234567890abcdef1234',
      publicKeyHex: kp.publicKeyHex,
      privateKeyHex: kp.privateKeyHex,
      keyStorage: 'file',
    });
    return kp;
  }

  it('sets blocked chain_divergence when server head is missing from ledger and sends nothing', async () => {
    const kp = createTestKeypair();
    writeLedgerAtomic(chainOf(2, kp.privateKeyHex));
    const srv = await startMockServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ chain_head: 'f'.repeat(64), chain_epoch: 0 }));
    });
    servers.push(srv);
    setupPaired(srv.url, kp);

    const res = await runSyncQueue();
    expect(res.blocked).toBe('chain_divergence');
    expect(res.sent).toBe(0);
    expect(srv.requests).toHaveLength(1);
  });

  it('recovers after 409 head refetch, and blocks on second 409', async () => {
    const kp = createTestKeypair();
    const records = chainOf(2, kp.privateKeyHex);
    writeLedgerAtomic(records);

    let headCalls = 0;
    const srv1 = await startMockServer((req, res) => {
      if (req.url.startsWith('/api/v1/chain_head')) {
        headCalls++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ chain_head: headCalls === 1 ? 'GENESIS' : records[0].record_hash }));
        return;
      }
      if (req.url === '/api/v1/decide') {
        const d = req.body.decision as Record<string, unknown>;
        if (d.record_hash === records[0].record_hash) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'chain_divergence' }));
        } else {
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'recorded' }));
        }
      }
    });
    servers.push(srv1);
    setupPaired(srv1.url, kp);

    const ok = await runSyncQueue();
    expect(ok.blocked).toBeNull();
    expect(ok.sent).toBe(1);

    const srv2 = await startMockServer((req, res) => {
      if (req.url.startsWith('/api/v1/chain_head')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ chain_head: 'GENESIS' }));
        return;
      }
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'chain_divergence' }));
    });
    servers.push(srv2);
    setupPaired(srv2.url, kp);

    const blocked = await runSyncQueue();
    expect(blocked.blocked).toBe('chain_divergence');
  });

  it('treats 200 duplicate as success and never logs secrets/summaries/paths/keys/signatures', async () => {
    const kp = createTestKeypair();
    const records = chainOf(2, kp.privateKeyHex);
    writeLedgerAtomic(records);

    const srv = await startMockServer((req, res) => {
      if (req.url.startsWith('/api/v1/chain_head')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ chain_head: 'GENESIS' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'duplicate' }));
    });
    servers.push(srv);
    setupPaired(srv.url, kp);

    const res = await runSyncQueue();
    expect(res.blocked).toBeNull();
    expect(res.sent).toBe(2);

    const combined = res.lines.join('\n') + fs.readFileSync(getSyncStateFile(), 'utf-8');
    expect(combined).not.toContain('SECRET_SUMMARY_');
    expect(combined).not.toContain('secret/internal/path.ts');
    expect(combined).not.toContain('SECRET_API_KEY_12345');
    expect(combined).not.toContain(kp.privateKeyHex);
    expect(combined).not.toContain(records[0].ed25519_signature);
  });

  it('maps 404 on chain_stubs to unsupported, 422 to rejected:<code>, and 426/401/403 to blocked reasons', async () => {
    const kp = createTestKeypair();
    const records = chainOf(1, kp.privateKeyHex);
    writeLedgerAtomic(records);

    const cases: Array<{ status: number; body: Record<string, unknown>; expected: string; stub?: boolean }> = [
      { status: 404, body: {}, expected: 'unsupported', stub: true },
      { status: 422, body: { error: 'bad_signature' }, expected: 'rejected:bad_signature' },
      { status: 426, body: {}, expected: 'upgrade_required' },
      { status: 401, body: {}, expected: 'auth' },
      { status: 403, body: {}, expected: 'forbidden' },
    ];

    for (const c of cases) {
      fs.writeFileSync(
        getSyncStateFile(),
        JSON.stringify({
          local_only: c.stub ? [records[0].record_hash] : [],
          blocked: null,
          next_attempt_at: null,
          backoff_ms: 0,
          rejected_record: null,
        })
      );
      const srv = await startMockServer((req, res) => {
        if (req.url.startsWith('/api/v1/chain_head')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ chain_head: 'GENESIS' }));
          return;
        }
        res.writeHead(c.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(c.body));
      });
      servers.push(srv);
      setupPaired(srv.url, kp);

      const res = await runSyncQueue();
      expect(res.blocked).toBe(c.expected);
    }
  });

  it('honors Retry-After on 429 and sets exponential backoff on 5xx / offline', async () => {
    const kp = createTestKeypair();
    writeLedgerAtomic(chainOf(1, kp.privateKeyHex));

    const srv429 = await startMockServer((req, res) => {
      if (req.url.startsWith('/api/v1/chain_head')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ chain_head: 'GENESIS' }));
        return;
      }
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '120' });
      res.end(JSON.stringify({ error: 'rate_limited' }));
    });
    servers.push(srv429);
    setupPaired(srv429.url, kp);

    await runSyncQueue();
    const state429 = readSyncState();
    expect(state429.backoff_ms).toBeGreaterThanOrEqual(120_000);
    expect(Date.parse(state429.next_attempt_at!)).toBeGreaterThan(Date.now() + 100_000);

    // 5xx increases backoff_ms
    const srv500 = await startMockServer((_req, res) => {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
    servers.push(srv500);
    setupPaired(srv500.url, kp);
    await runSyncQueue();
    const state500 = readSyncState();
    expect(state500.backoff_ms).toBe(240_000);

    // Offline (closed port) also increases backoff_ms
    const closedUrl = srv500.url;
    await srv500.close();
    setupPaired(closedUrl, kp);
    await runSyncQueue();
    const stateOffline = readSyncState();
    expect(stateOffline.backoff_ms).toBe(480_000);
  });

  it('enforces single concurrent sync via lock, takes over stale lock, and refreshes timestamp', async () => {
    const kp = createTestKeypair();
    const records = chainOf(2, kp.privateKeyHex);
    writeLedgerAtomic(records);

    let lockMtimeAfterFirstReq = 0;
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => (releaseSlow = r));
    let enteredSlow = false;
    let signalEntered!: () => void;
    const enteredPromise = new Promise<void>((r) => (signalEntered = r));

    const srv = await startMockServer(async (req, res) => {
      if (req.url.startsWith('/api/v1/chain_head')) {
        if (!enteredSlow) {
          enteredSlow = true;
          signalEntered();
          await slowGate;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ chain_head: 'GENESIS' }));
        return;
      }
      const meta = JSON.parse(fs.readFileSync(path.join(getSyncLockDir(), 'meta.json'), 'utf-8'));
      lockMtimeAfterFirstReq = meta.time;
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'recorded' }));
    });
    servers.push(srv);
    setupPaired(srv.url, kp);

    const p1 = runSyncQueue();
    await enteredPromise;
    const initialMeta = JSON.parse(fs.readFileSync(path.join(getSyncLockDir(), 'meta.json'), 'utf-8'));
    await new Promise((r) => setTimeout(r, 15));

    // Concurrent second call must be skipped
    const p2 = await runSyncQueue();
    expect(p2.skipped).toBe(true);

    releaseSlow();
    const r1 = await p1;
    expect(r1.skipped).toBe(false);
    expect(r1.sent).toBe(2);
    expect(lockMtimeAfterFirstReq).toBeGreaterThanOrEqual(initialMeta.time);

    // Stale lock (> 60s) is taken over
    fs.mkdirSync(getSyncLockDir(), { recursive: true });
    fs.writeFileSync(
      path.join(getSyncLockDir(), 'meta.json'),
      JSON.stringify({ pid: process.pid, time: Date.now() - SYNC_LOCK_STALE_MS - 5000 })
    );
    const r3 = await runSyncQueue();
    expect(r3.skipped).toBe(false);
    expect(r3.sent).toBe(2);
  });

  it('background run prints nothing and never throws even on error', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    setupPaired('http://127.0.0.1:1');

    const res = await runSyncQueue({ background: true });
    expect(res.exitCode).toBe(0);
    expect(logSpy).not.toHaveBeenCalled();
    expect(errSpy).not.toHaveBeenCalled();
  });

  it('rejects insecure non-localhost http URLs without sending API key', async () => {
    const kp = createTestKeypair();
    setupPaired('http://example.com', kp);
    const res = await getChainHead('guid-1');
    expect(res).toEqual({ status: 0, body: { error: 'insecure_url' } });
  });
});

describe('pair & decide integration', () => {
  it('pair sends workstation_guid, maps error responses, and cancels before saving config', async () => {
    expect(pairErrorMessage(409, { error: 'key_mismatch' })).toContain('different key');
    expect(pairErrorMessage(409, { error: 'workstation_guid_already_in_use' })).toContain('different account');
    expect(pairErrorMessage(401, {})).toContain('API key invalid or expired');
    expect(pairErrorMessage(426, {})).toContain('Upgrade the AnchorGit CLI');
    expect(pairErrorMessage(429, {})).toContain('Retry');

    const srv = await startMockServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'paired',
          workstation_guid: req.body.workstation_guid,
          chain_head: 'GENESIS',
          chain_epoch: 0,
          username: 'alice',
        })
      );
    });
    servers.push(srv);
    process.env.ANCHORGIT_API_URL = srv.url;

    vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('EXIT_TEST');
    }) as never);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(handlePair('tok_123', { noHistory: true })).rejects.toThrow('EXIT_TEST');
    expect(srv.requests).toHaveLength(1);
    expect(srv.requests[0].body.workstation_guid).toBeTruthy();
    const firstPub = srv.requests[0].body.public_key_hex;
    expect(getConfig().username).toBe('alice');

    // Re-pairing must reuse the exact same key
    await expect(handlePair('tok_123', { noHistory: true })).rejects.toThrow('EXIT_TEST');
    expect(srv.requests[1].body.public_key_hex).toBe(firstPub);
  });

  it('decide with unreachable server finishes under 300ms with exit 0 and writes ledger', async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anchor-decide-bench-'));
    try {
      execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
      fs.writeFileSync(path.join(repoDir, 'a.ts'), 'export const a = 1;\n');
      execFileSync('git', ['add', 'a.ts'], { cwd: repoDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
      fs.writeFileSync(path.join(repoDir, 'a.ts'), 'export const a = 2;\n');

      const kp = createTestKeypair();
      saveConfig({
        apiKey: 'tok',
        apiUrl: 'http://127.0.0.1:1',
        username: 'tester',
        workstationGuid: 'guid-bench-1234',
        publicKeyHex: kp.publicKeyHex,
        privateKeyHex: kp.privateKeyHex,
        keyStorage: 'file',
      });

      const binPath = path.resolve(__dirname, '../bin/anchor.js');
      const start = performance.now();
      execFileSync(process.execPath, [binPath, 'decide', 'Bench architectural note'], {
        cwd: repoDir,
        env: { ...process.env, ANCHOR_HOME: tmpAnchorHome, ANCHOR_NO_KEYCHAIN: '1' },
        stdio: 'pipe',
      });
      const elapsed = performance.now() - start;
      expect(elapsed).toBeLessThan(300);

      const ledger = JSON.parse(fs.readFileSync(path.join(tmpAnchorHome, 'ledger.json'), 'utf-8'));
      expect(ledger).toHaveLength(1);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('pair with no token when already paired prints message and changes nothing', async () => {
    const kp = createTestKeypair();
    saveConfig({
      apiKey: 'SECRET_KEY_ABC',
      apiUrl: 'https://api.anchorgit.com',
      username: 'alice',
      workstationGuid: 'ws-keep-123',
      publicKeyHex: kp.publicKeyHex,
      privateKeyHex: kp.privateKeyHex,
      keyStorage: 'file',
      pairedAt: '2026-12-01T00:00:00.000Z',
    });

    vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('EXIT_0');
    }) as never);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((m?: unknown) => logs.push(String(m ?? '')));

    await expect(handlePair(undefined)).rejects.toThrow('EXIT_0');
    expect(logs.join('\n')).toContain('Already paired as @alice (https://api.anchorgit.com). To re-pair, run: anchor pair <api-key>');
    expect(getConfig().pairedAt).toBe('2026-12-01T00:00:00.000Z');
    expect(getConfig().workstationGuid).toBe('ws-keep-123');
  });

  it('pair --no-history only marks records after server chain_head; previously synced decision + later commit_link sends in full', async () => {
    const kp = createTestKeypair();
    const d0 = hashedDecision('11111111-1111-4111-8111-111111111111', 'GENESIS', kp.privateKeyHex);
    const c1 = hashedCommitLink('22222222-2222-4222-8222-222222222222', d0.record_hash, d0.id, kp.privateKeyHex);
    writeLedgerAtomic([d0]);
    saveConfig({
      apiKey: 'tok_old',
      username: 'alice',
      workstationGuid: 'ws-guid-123',
      publicKeyHex: kp.publicKeyHex,
      privateKeyHex: kp.privateKeyHex,
      keyStorage: 'file',
    });
    updateSyncState({ server_head: d0.record_hash });

    const decidePosts: Array<Record<string, unknown>> = [];
    const srv = await startMockServer((req, res) => {
      if (req.url === '/api/v1/pair') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'paired', workstation_guid: 'ws-guid-123', chain_head: d0.record_hash, username: 'alice' }));
        return;
      }
      if (req.url.startsWith('/api/v1/chain_head')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ chain_head: d0.record_hash, chain_epoch: 1 }));
        return;
      }
      if (req.url === '/api/v1/decide') {
        decidePosts.push(req.body.decision as Record<string, unknown>);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'recorded' }));
        return;
      }
      res.writeHead(500);
      res.end('{}');
    });
    servers.push(srv);
    process.env.ANCHORGIT_API_URL = srv.url;
    saveConfig({ apiUrl: srv.url });

    vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('EXIT_0');
    }) as never);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    // Re-pair with --no-history when d0 is already synced
    await expect(handlePair('tok_new', { noHistory: true })).rejects.toThrow('EXIT_0');
    expect(readSyncState().local_only).not.toContain(d0.record_hash);

    // Later commit_link targeting d0 is appended and synced -> must go to /api/v1/decide in full
    writeLedgerAtomic([d0, c1]);
    const syncRes = await runSyncQueue();
    expect(syncRes.blocked).toBeNull();
    expect(syncRes.sent).toBe(1);
    expect(decidePosts).toHaveLength(1);
    expect(decidePosts[0].record_type).toBe('commit_link');
    expect(decidePosts[0].target_decision_id).toBe(d0.id);
  });

  it('whoami omits profile link when unsynced or private, and prints no Decision Graph', async () => {
    const kp = createTestKeypair();
    const d0 = hashedDecision('dec-whoami', 'GENESIS', kp.privateKeyHex);
    writeLedgerAtomic([d0]);
    saveConfig({
      apiKey: 'tok',
      apiUrl: 'https://api.anchorgit.com',
      username: 'alice',
      workstationGuid: 'ws-1',
      publicKeyHex: kp.publicKeyHex,
      privateKeyHex: kp.privateKeyHex,
      keyStorage: 'file',
    });

    vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('EXIT_0');
    }) as never);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((m?: unknown) => logs.push(String(m ?? '')));

    await expect(async () => handleWhoami()).rejects.toThrow('EXIT_0');
    expect(logs.join('\n')).not.toContain('anchorgit.com/p/alice');
    expect(logs.join('\n')).not.toContain('Decision Graph');
  });
});

describe('network error classification & last_error reporting', () => {
  it('maps each network failure type to its code and never leaks API key', async () => {
    expect(classifyNetworkError(Object.assign(new Error('getaddrinfo ENOTFOUND x'), { code: 'ENOTFOUND' }))).toBe('dns');
    expect(classifyNetworkError(Object.assign(new Error('Aborted'), { name: 'AbortError' }))).toBe('timeout');
    expect(classifyNetworkError(Object.assign(new Error('TLS fail'), { cause: { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' } }))).toBe('tls');
    expect(classifyNetworkError(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }))).toBe('refused');
    expect(classifyNetworkError(Object.assign(new Error('fetch failed'), { cause: { message: 'unexpected redirect' } }))).toBe('redirect');
    expect(classifyNetworkError(new Error('something else'))).toBe('other');

    const redirectSrv = await startMockServer((_req, res) => {
      res.writeHead(302, { Location: 'https://other.example/' });
      res.end();
    });
    servers.push(redirectSrv);

    const kp = createTestKeypair();
    writeLedgerAtomic(chainOf(1, kp.privateKeyHex));
    saveConfig({
      apiKey: 'SUPER_SECRET_API_KEY_XYZ',
      apiUrl: redirectSrv.url,
      username: 'tester',
      workstationGuid: 'ws-net-test',
      publicKeyHex: kp.publicKeyHex,
      privateKeyHex: kp.privateKeyHex,
      keyStorage: 'file',
    });

    const redirectRes = await getChainHead('ws-net-test');
    expect(redirectRes).toEqual({ status: 0, body: { error: 'redirect' } });

    const syncRes = await runSyncQueue();
    expect(syncRes.exitCode).toBe(1);
    expect(syncRes.lines.join('\n')).toContain('Cloud unreachable (redirect). Will retry later.');
    expect(syncRes.lines.join('\n')).not.toContain('SUPER_SECRET_API_KEY_XYZ');

    const state = readSyncState();
    expect(state.last_error).toBe('redirect');
    expect(state.last_attempt_at).toBeTruthy();

    vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('EXIT_0');
    }) as never);
    const statusLogs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((m?: unknown) => statusLogs.push(String(m ?? '')));
    await expect(handleSync({ status: true })).rejects.toThrow('EXIT_0');
    expect(statusLogs.join('\n')).toContain('Last error: redirect');
    expect(statusLogs.join('\n')).not.toContain('SUPER_SECRET_API_KEY_XYZ');
  });
});
