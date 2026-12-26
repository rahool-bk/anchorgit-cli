import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import {
  canonicalizeJson,
  buildCanonicalString,
  signPayload,
  verifySignature,
} from '../src/core/crypto.js';

describe('Ed25519 Crypto Module (RFC 8785 JCS)', () => {
  // Generate a test keypair
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const privateDer = privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer;
  const publicDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const privateHex = privateDer.toString('hex');
  const publicHex = publicDer.toString('hex');

  const samplePayload = {
    record_type: 'decision',
    id: '64c67a7c-bb07-4942-b071-776155c8d555',
    workstation_guid: '261ef98cc3c99915d4ff6828729dfa64',
    timestamp: '2026-11-21T01:00:00.000Z',
    decision_summary: 'Migrate session cache to Redis',
    category: 'architecture',
    commit_sha: 'uncommitted',
    base_commit_sha: '116b575a00000000000000000000000000000000',
    patch_id: 'bc17331add46b4dc94d1e296ccad8fc7e4d6f847',
    branch: 'main',
    lines_added: 42,
    lines_deleted: 12,
    diff_sha256: '936a849f40f174bc4c28202ecfd37563337148d15c484577649d38d90980efd8',
    affected_files: ['src/auth/session.ts'],
    deliberation_seconds: 120,
    deliberation_source: 'cli_user_declared',
    key_storage: 'keychain' as const,
    parent_record_hash: 'GENESIS',
  };

  it('canonicalizes JSON per RFC 8785 (lexicographical key sorting, zero whitespace)', () => {
    const unordered = {
      z: 1,
      a: 'hello',
      m: [3, 2, 1],
      b: { y: true, x: false },
    };
    const canonical = canonicalizeJson(unordered);
    expect(canonical).toBe('{"a":"hello","b":{"x":false,"y":true},"m":[3,2,1],"z":1}');
  });

  it('omits undefined fields during RFC 8785 canonicalization', () => {
    const withUndefined = {
      id: '123',
      optional: undefined,
      active: true,
    };
    expect(canonicalizeJson(withUndefined)).toBe('{"active":true,"id":"123"}');
  });

  it('builds canonical string deterministically', () => {
    const s1 = buildCanonicalString(samplePayload);
    const s2 = buildCanonicalString(samplePayload);
    expect(s1).toBe(s2);
    expect(s1).toContain('"commit_sha":"uncommitted"');
    expect(s1).toContain('"patch_id":"bc17331add46b4dc94d1e296ccad8fc7e4d6f847"');
    expect(s1).toContain('"parent_record_hash":"GENESIS"');
  });

  it('signs payload and verifies successfully with public key', async () => {
    const signature = await signPayload(samplePayload, privateHex);
    expect(signature).toBeDefined();
    expect(typeof signature).toBe('string');
    expect(signature.length).toBeGreaterThan(40);

    const isValid = verifySignature(samplePayload, signature, publicHex);
    expect(isValid).toBe(true);
  });

  it('fails verification if decision_summary is altered', async () => {
    const signature = await signPayload(samplePayload, privateHex);
    const tampered = {
      ...samplePayload,
      decision_summary: 'Malicious attacker changed the decision intent',
    };
    expect(verifySignature(tampered, signature, publicHex)).toBe(false);
  });

  it('fails verification if commit_sha, patch_id, or base_commit_sha is altered', async () => {
    const signature = await signPayload(samplePayload, privateHex);

    expect(verifySignature({ ...samplePayload, commit_sha: '0000000' }, signature, publicHex)).toBe(false);
    expect(verifySignature({ ...samplePayload, patch_id: '1111111' }, signature, publicHex)).toBe(false);
    expect(verifySignature({ ...samplePayload, base_commit_sha: '2222222' }, signature, publicHex)).toBe(false);
  });

  it('fails verification if parent_record_hash (chain position) is altered', async () => {
    const signature = await signPayload(samplePayload, privateHex);
    const transplanted = {
      ...samplePayload,
      parent_record_hash: 'attacker-transplanted-hash',
    };
    expect(verifySignature(transplanted, signature, publicHex)).toBe(false);
  });

  it('fails verification if key_storage assurance level is tampered', async () => {
    const signature = await signPayload(samplePayload, privateHex);
    const tamperedStorage = {
      ...samplePayload,
      key_storage: 'file', // Attacker claims file storage is keychain or vice versa
    };
    expect(verifySignature(tamperedStorage, signature, publicHex)).toBe(false);
  });

  it('fails verification with an incorrect public key', async () => {
    const signature = await signPayload(samplePayload, privateHex);
    const otherKeyPair = crypto.generateKeyPairSync('ed25519');
    const otherPublicHex = (otherKeyPair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer).toString('hex');

    expect(verifySignature(samplePayload, signature, otherPublicHex)).toBe(false);
  });
});
