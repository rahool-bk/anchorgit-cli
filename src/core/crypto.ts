/**
 * crypto.ts — Ed25519 workstation keypair and RFC 8785 (JCS) canonical signing.
 *
 * Key lifecycle:
 *   1. `generateWorkstationKeypair()` — called once from `anchor pair`.
 *      Generates an Ed25519 keypair, stores the private key in the OS keychain
 *      (via keytar / OS Credential Store), and returns the public key (hex)
 *      for registration with the server.
 *
 *   2. `canonicalizeJson(payload)` — produces a deterministic canonical JSON
 *      byte stream conforming to RFC 8785 (JSON Canonicalization Scheme).
 *      All fields (parent_record_hash, source, deliberation, patch_id, etc.)
 *      are cryptographically bound under the signature.
 *
 *   3. `signPayload(canonicalPayload)` — signs the RFC 8785 canonical string
 *      with the workstation private key. Returns a base64url Ed25519 signature.
 *
 *   4. `verifySignature(payload, sig, pubKey)` — verifies an Ed25519 signature
 *      against the RFC 8785 canonical representation.
 *
 * Maintenance Note on `keytar`:
 *   The atom/node-keytar project was archived by GitHub. AnchorGit currently
 *   uses it for OS Keychain access on macOS, Windows Credential Manager, and Linux
 *   SecretService. In a future release, this will be migrated to `@napi-rs/keyring`
 *   (active Rust-backed NAPI binding) or direct platform CLI helpers.
 */

import crypto from 'node:crypto';
import { getConfig } from './config.js';

// Lazy-load keytar so the module can be imported in environments where the
// native addon hasn't been built.
async function getKeytar() {
  try {
    return (await import('keytar')).default ?? (await import('keytar'));
  } catch {
    throw new Error(
      'keytar native module not available. ' +
      'Run `npm install keytar` and ensure native build tools are present.'
    );
  }
}

const KEYCHAIN_SERVICE = 'anchorgit-cli';
const KEYCHAIN_ACCOUNT = 'workstation-private-key';

// ---------------------------------------------------------------------------
// RFC 8785 JSON Canonicalization Scheme (JCS) Implementation
// ---------------------------------------------------------------------------

/**
 * Serializes any JavaScript value into a deterministic canonical JSON string
 * conforming to RFC 8785 (JSON Canonicalization Scheme).
 *
 * Key guarantees:
 * - Object properties sorted lexicographically by UTF-16 code units.
 * - Whitespace strictly omitted between tokens.
 * - Numbers serialized according to ECMAScript standard specification.
 * - Undefined object values omitted.
 */
export function canonicalizeJson(value: any): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    const elements = value.map((el) => canonicalizeJson(el));
    return `[${elements.join(',')}]`;
  }

  const sortedKeys = Object.keys(value).sort();
  const pairs: string[] = [];

  for (const k of sortedKeys) {
    if (value[k] !== undefined) {
      pairs.push(`${JSON.stringify(k)}:${canonicalizeJson(value[k])}`);
    }
  }

  return `{${pairs.join(',')}}`;
}

/**
 * Builds the canonical string from a payload using RFC 8785 JSON Canonicalization.
 */
export function buildCanonicalString(payload: Record<string, any>): string {
  return canonicalizeJson(payload);
}

// ---------------------------------------------------------------------------
// Keypair generation
// ---------------------------------------------------------------------------

export interface WorkstationKeypair {
  /** Hex-encoded Ed25519 public key — safe to register with the server. */
  publicKeyHex: string;
  /** Whether the private key was successfully stored in the OS keychain. */
  keychainStored: boolean;
  /** Fallback hex private key if OS keychain storage failed. */
  fallbackPrivateKeyHex?: string;
}

function publicKeyHexFromPrivateHex(privateKeyHex: string): string {
  const privateDer = Buffer.from(privateKeyHex, 'hex');
  try {
    const privateKey = crypto.createPrivateKey({ key: privateDer, format: 'der', type: 'pkcs8' });
    const publicKey = crypto.createPublicKey(privateKey);
    const publicKeyDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
    return publicKeyDer.toString('hex');
  } finally {
    privateDer.fill(0);
  }
}

/**
 * Returns an existing Ed25519 keypair if already stored in the OS keychain or
 * config file, or generates a new one once and persists it.
 *
 * Re-pairing reuses the existing key so the workstation key does not change.
 */
export async function generateWorkstationKeypair(): Promise<WorkstationKeypair> {
  const configPrivateKeyHex = getConfig().privateKeyHex;
  const skipKeychain = process.env.ANCHOR_NO_KEYCHAIN === '1';

  if (process.env.ANCHOR_HOME && configPrivateKeyHex) {
    return {
      publicKeyHex: publicKeyHexFromPrivateHex(configPrivateKeyHex),
      keychainStored: false,
      fallbackPrivateKeyHex: configPrivateKeyHex,
    };
  }

  if (!skipKeychain) {
    try {
      const keytar = await getKeytar();
      const existing = await keytar.getPassword(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
      if (existing) {
        return {
          publicKeyHex: publicKeyHexFromPrivateHex(existing),
          keychainStored: true,
        };
      }
    } catch {
      // keytar unavailable — check config fallback below
    }
  }

  if (configPrivateKeyHex) {
    return {
      publicKeyHex: publicKeyHexFromPrivateHex(configPrivateKeyHex),
      keychainStored: false,
      fallbackPrivateKeyHex: configPrivateKeyHex,
    };
  }

  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');

  const privateKeyDer = privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer;
  const publicKeyDer  = publicKey.export({ type: 'spki',  format: 'der' }) as Buffer;

  const privateKeyHex = privateKeyDer.toString('hex');
  const publicKeyHex  = publicKeyDer.toString('hex');

  let keychainStored = false;
  if (!skipKeychain) {
    try {
      const keytar = await getKeytar();
      await keytar.setPassword(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, privateKeyHex);
      keychainStored = true;
    } catch (err: any) {
      process.stderr.write(
        `[anchor:crypto] ⚠️  Could not store private key in OS keychain: ${err.message}\n` +
        `  Falling back to config file storage (0600 permissions).\n`
      );
    }
  }

  // Best-effort: zero out the DER buffer immediately after use
  privateKeyDer.fill(0);

  return {
    publicKeyHex,
    keychainStored,
    fallbackPrivateKeyHex: keychainStored ? undefined : privateKeyHex,
  };
}

// ---------------------------------------------------------------------------
// Private key retrieval (from keychain, with config-file fallback)
// ---------------------------------------------------------------------------

/**
 * Retrieves the workstation private key.
 * Tries the OS keychain first; falls back to the `privateKeyHex` field in
 * config.json (populated when keychain was unavailable at pair time).
 *
 * Returns the PKCS8 DER buffer or throws if no key is found.
 */
async function loadPrivateKeyDer(explicitPrivateKeyHex?: string): Promise<Buffer> {
  // 1. Explicit key parameter (e.g. in tests or direct config key)
  if (explicitPrivateKeyHex) {
    return Buffer.from(explicitPrivateKeyHex, 'hex');
  }

  const configPrivateKeyHex = getConfig().privateKeyHex;
  if (process.env.ANCHOR_HOME && configPrivateKeyHex) {
    return Buffer.from(configPrivateKeyHex, 'hex');
  }

  // 2. OS keychain
  if (process.env.ANCHOR_NO_KEYCHAIN !== '1') {
    try {
      const keytar = await getKeytar();
      const stored = await keytar.getPassword(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
      if (stored) {
        return Buffer.from(stored, 'hex');
      }
    } catch {
      // keytar unavailable
    }
  }

  // 3. Config file fallback
  if (configPrivateKeyHex) {
    return Buffer.from(configPrivateKeyHex, 'hex');
  }

  throw new Error(
    'No workstation private key found in OS keychain or config.\n' +
    'Run `anchor pair` to generate a keypair.'
  );
}

// ---------------------------------------------------------------------------
// Signing & Verification (RFC 8785)
// ---------------------------------------------------------------------------

/**
 * Signs an object payload using RFC 8785 JSON Canonicalization and Ed25519.
 * Returns a base64url-encoded Ed25519 signature.
 *
 * @param payload              - Object to canonically serialize and sign.
 * @param explicitPrivateKeyHex - Optional hex private key override.
 */
export async function signPayload(
  payload: Record<string, any>,
  explicitPrivateKeyHex?: string
): Promise<string> {
  const privateDer = await loadPrivateKeyDer(explicitPrivateKeyHex);

  try {
    const privateKey = crypto.createPrivateKey({ key: privateDer, format: 'der', type: 'pkcs8' });
    const canonical = canonicalizeJson(payload);
    const signature = crypto.sign(null, Buffer.from(canonical, 'utf-8'), privateKey);
    return signature.toString('base64url');
  } finally {
    privateDer.fill(0);
  }
}

/**
 * Verifies an Ed25519 signature over an object payload using RFC 8785 JCS.
 */
export function verifySignature(
  payload: Record<string, any>,
  signatureBase64url: string,
  publicKeyHex: string
): boolean {
  try {
    const publicKey = crypto.createPublicKey({
      key: Buffer.from(publicKeyHex, 'hex'),
      format: 'der',
      type: 'spki',
    });
    const canonical = canonicalizeJson(payload);
    return crypto.verify(
      null,
      Buffer.from(canonical, 'utf-8'),
      publicKey,
      Buffer.from(signatureBase64url, 'base64url')
    );
  } catch {
    return false;
  }
}

/**
 * Computes a SHA-256 hash of an object serialized via RFC 8785 JCS.
 */
export function computeJsonSha256(payload: Record<string, any>): string {
  const canonical = canonicalizeJson(payload);
  return crypto.createHash('sha256').update(canonical, 'utf-8').digest('hex');
}
