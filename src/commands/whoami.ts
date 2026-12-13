import { getConfig } from '../core/config.js';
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

  console.log(`\n⚓ AnchorGit Workstation Identity:`);
  console.log(`   ├─ Mode:        ${isPaired ? `Paired (@${config.username})` : 'Local Offline'}`);
  console.log(`   ├─ Workstation: ${config.workstationGuid ? config.workstationGuid.substring(0, 12) + '...' : 'Local'}`);
  if (config.publicKeyHex) {
    console.log(`   ├─ Public Key:  ${config.publicKeyHex.substring(0, 24)}... (Ed25519)`);
  }
  console.log(`   ├─ Key Storage: ${storageLabel}`);
  if (config.username) {
    console.log(`   ├─ Profile:     https://anchorgit.com/p/${config.username}`);
  }
  console.log(`   └─ Paired At:   ${config.pairedAt || 'N/A'}\n`);

  if (!isPaired) {
    console.log(`💡 Tip: Connect to AnchorGit Cloud using: anchor pair <api-key>\n`);
  }

  process.exit(0);
}
