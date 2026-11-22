import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';

/**
 * Provenance tag describing how deliberation_seconds was captured.
 *
 * - `ide_passive_tracker`  — Set by the VS Code extension; the timer ran
 *   passively while the developer was active in the IDE window.
 *   NOTE: This is a declared source — the flag is self-reported by the caller.
 * - `cli_user_declared`    — Set when the user invokes `anchor decide`
 *   manually from the terminal and supplies the duration themselves.
 */
export type ProvenanceSource = 'ide_passive_tracker' | 'cli_user_declared' | 'cursor_agent' | 'claude_code' | 'git_commit';

/**
 * Key storage assurance level:
 * - `keychain` — Private key stored in the OS Keychain (macOS Keychain, Windows Credential Manager, Linux Secret Service).
 * - `file`     — Fallback: private key stored in ~/.anchor/config.json (chmod 0600). Gives weaker assurance to audit vault.
 */
export type KeyStorageType = 'keychain' | 'file';

export interface AnchorConfig {
  apiKey?: string;
  apiUrl?: string;
  username?: string;
  /** Hex-encoded Ed25519 SPKI DER public key. */
  publicKeyHex?: string;
  /**
   * Fallback: hex-encoded PKCS8 DER private key, only written when the OS
   * keychain was unavailable at pair time. File permissions strictly restricted to 0600.
   */
  privateKeyHex?: string;
  keyStorage?: KeyStorageType;
  workstationGuid?: string;
  pairedAt?: string;
}

export const CONFIG_DIR = path.join(os.homedir(), '.anchor');
export const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');

export function getConfig(): AnchorConfig {
  if (!fs.existsSync(CONFIG_FILE)) {
    return {
      apiUrl: process.env.ANCHORGIT_API_URL || 'https://api.anchorgit.com',
    };
  }

  try {
    const rawData = fs.readFileSync(CONFIG_FILE, 'utf-8');
    const parsed = JSON.parse(rawData);

    return {
      apiKey: parsed.apiKey,
      apiUrl: process.env.ANCHORGIT_API_URL || parsed.apiUrl || 'https://api.anchorgit.com',
      username: parsed.username || 'developer',
      publicKeyHex: parsed.publicKeyHex,
      privateKeyHex: parsed.privateKeyHex,
      keyStorage: parsed.keyStorage || (parsed.privateKeyHex ? 'file' : 'keychain'),
      workstationGuid: parsed.workstationGuid,
      pairedAt: parsed.pairedAt,
    };
  } catch {
    return {
      apiUrl: process.env.ANCHORGIT_API_URL || 'https://api.anchorgit.com',
    };
  }
}

export function saveConfig(newConfig: Partial<AnchorConfig>): void {
  try {
    if (!fs.existsSync(CONFIG_DIR)) {
      // Restrict directory permissions to owner only (rwx------ / 0700)
      fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
    } else {
      try {
        fs.chmodSync(CONFIG_DIR, 0o700);
      } catch {}
    }

    const currentConfig = getConfig();
    const updatedConfig: AnchorConfig = {
      ...currentConfig,
      ...newConfig,
    };

    // Write file with 0o600 permissions (rw-------)
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(updatedConfig, null, 2), {
      encoding: 'utf-8',
      mode: 0o600,
    });

    try {
      fs.chmodSync(CONFIG_FILE, 0o600);
    } catch {}
  } catch (err: any) {
    throw new Error(`Failed to save configuration: ${err.message}`);
  }
}

/**
 * Returns the stored workstation GUID, or generates a random UUID if none exists.
 * No longer derives from hardware — uses a stable random UUID generated at first pair.
 */
export function getOrGenerateWorkstationGuid(): string {
  const config = getConfig();
  if (config.workstationGuid) {
    return config.workstationGuid;
  }

  const newGuid = randomUUID().replace(/-/g, '').substring(0, 32);
  saveConfig({ workstationGuid: newGuid });
  return newGuid;
}
