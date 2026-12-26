import { getConfig } from '../core/config.js';
import { readLedger } from '../core/ledger.js';
import { readSyncState } from '../core/sync-state.js';
import { recordSyncStatusLine } from '../core/sync.js';

export function handleWhoami(): void {
  const config = getConfig();
  const paused = recordSyncStatusLine();
  if (paused) {
    console.log(`\n${paused}`);
  }

  const isPaired = Boolean(config.apiKey && config.username);
  const storageLabel = config.keyStorage === 'keychain'
    ? 'OS Keychain (High Assurance)'
    : 'File Fallback (~/.anchor/config.json 0600 - Weaker Assurance)';

  const records = readLedger().filter((r) => Boolean(r.record_hash));
  const localHead = records.length > 0 ? records[records.length - 1].record_hash : null;
  const syncState = readSyncState();
  const isSynced = Boolean(localHead && syncState.server_head === localHead);
  const isPublicProfile = Boolean((config as { profilePublic?: boolean }).profilePublic);

  console.log(`\n⚓ AnchorGit Workstation Identity:`);
  console.log(`   ├─ Mode:        ${isPaired ? `Paired (@${config.username})` : 'Local Offline'}`);
  console.log(`   ├─ Workstation: ${config.workstationGuid ? config.workstationGuid.substring(0, 12) + '...' : 'Local'}`);
  if (config.publicKeyHex) {
    console.log(`   ├─ Public Key:  ${config.publicKeyHex.substring(0, 24)}... (Ed25519)`);
  }
  console.log(`   ├─ Key Storage: ${storageLabel}`);
  if (isPaired && isSynced && isPublicProfile) {
    console.log(`   ├─ Profile:     https://anchorgit.com/p/${config.username}`);
  }
  console.log(`   └─ Paired At:   ${config.pairedAt || 'N/A'}\n`);

  if (!isPaired) {
    console.log(`💡 Tip: Connect to AnchorGit Cloud using: anchor pair <api-key>\n`);
  }

  process.exit(0);
}
