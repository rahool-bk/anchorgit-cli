import { randomUUID } from 'node:crypto';
import os from 'node:os';
import readline from 'node:readline';
import { getChainHead, pairWorkstation } from '../api/client.js';
import { saveConfig, getConfig, KeyStorageType } from '../core/config.js';
import { generateWorkstationKeypair } from '../core/crypto.js';
import { readLedger } from '../core/ledger.js';
import { readSyncState } from '../core/sync-state.js';
import { clearSyncBlock, markLocalOnly, pendingAfterHead, requestBackgroundSync } from '../core/sync.js';

export interface PairOptions {
  sendHistory?: boolean;
  noHistory?: boolean;
}

async function promptChoice(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase());
    });
  });
}

export function pairErrorMessage(status: number, body: Record<string, unknown>): string {
  const error = String(body.error || '');
  if (status === 409 && error === 'key_mismatch') {
    return 'This workstation ID is registered with a different key (reinstall or lost key). Key rotation is not available yet; contact support.';
  }
  if (status === 409) {
    return 'This workstation ID is registered to a different account.';
  }
  if (status === 401) {
    return 'API key invalid or expired. Generate a new one in the dashboard.';
  }
  if (status === 426) {
    return 'Upgrade the AnchorGit CLI.';
  }
  return 'Pairing failed. Retry in a moment.';
}

function printPairHttpError(status: number, body: Record<string, unknown>): void {
  console.error(pairErrorMessage(status, body));
}

async function resolveHistoryChoice(
  count: number,
  options: PairOptions
): Promise<'a' | 'n' | 'c'> {
  if (options.sendHistory) {
    return 'a';
  }
  if (options.noHistory) {
    return 'n';
  }
  if (!process.stdin.isTTY) {
    return 'n';
  }

  console.log(`\nFound ${count} local records. Send them to the cloud?`);
  console.log('  [a] Send all');
  console.log('  [n] Send hash links only (summaries stay on this machine)');
  console.log('  [c] Cancel pairing');
  const answer = await promptChoice('Choice [a/n/c]: ');
  if (answer === 'a' || answer === 'n' || answer === 'c') {
    return answer;
  }
  return 'c';
}

export async function handlePair(token?: string, options: PairOptions = {}): Promise<void> {
  try {
    const config = getConfig();
    const apiUrl = config.apiUrl || process.env.ANCHORGIT_API_URL || 'https://api.anchorgit.com';
    const cleanToken = token?.trim();

    if (!cleanToken && config.apiKey) {
      console.log(`Already paired as @${config.username || 'developer'} (${apiUrl}). To re-pair, run: anchor pair <api-key>`);
      process.exit(0);
    }

    // Generate GUID in memory; persist via saveConfig only after pairing succeeds.
    const workstationGuid = config.workstationGuid || randomUUID().replace(/-/g, '').substring(0, 32);

    console.log('\n⚓ Preparing Ed25519 workstation keypair...');
    let publicKeyHex: string;
    let keychainStored: boolean;
    let fallbackPrivateKeyHex: string | undefined;

    try {
      ({ publicKeyHex, keychainStored, fallbackPrivateKeyHex } = await generateWorkstationKeypair());
    } catch (err: any) {
      console.error(`Failed to generate keypair: ${err.message}`);
      process.exit(1);
    }

    const keyStorage: KeyStorageType = keychainStored ? 'keychain' : 'file';

    if (!keychainStored) {
      console.log('\n' + '─'.repeat(70));
      console.warn('OS Keychain service unavailable.');
      console.warn('The private key was stored in ~/.anchor/config.json (chmod 0600).');
      console.warn('Records signed with this key will carry `key_storage: "file"`.');
      console.log('─'.repeat(70) + '\n');
    }

    if (!cleanToken) {
      const localUser = os.userInfo().username || 'local-developer';

      saveConfig({
        username: localUser,
        publicKeyHex,
        keyStorage,
        workstationGuid,
        ...(fallbackPrivateKeyHex ? { privateKeyHex: fallbackPrivateKeyHex } : {}),
        pairedAt: new Date().toISOString(),
      });

      console.log(`\n⚓ Operating in Local Workstation Mode`);
      console.log(`   Public Key:  ${publicKeyHex.substring(0, 24)}...`);
      console.log(`   Key Storage: ${keychainStored ? 'OS Keychain' : 'file fallback'}`);
      console.log(`   Local User:  @${localUser}`);
      console.log(`\nWorkstation initialized locally. Run \`anchor decide\` to notarize decisions locally.\n`);
      process.exit(0);
    }

    const records = readLedger().filter((r) => r.record_hash);
    const cachedHead = readSyncState().server_head || 'GENESIS';
    const cachedPending = pendingAfterHead(records, cachedHead);
    const unsyncedCount = cachedPending === 'missing_head' ? records.length : cachedPending.length;

    let historyChoice: 'a' | 'n' | 'c' = 'a';
    if (unsyncedCount > 0) {
      historyChoice = await resolveHistoryChoice(unsyncedCount, options);
      if (historyChoice === 'c') {
        console.log('Pairing cancelled.');
        process.exit(1);
      }
    }

    console.log(`\n⚓ Pairing workstation with AnchorGit Cloud...`);
    console.log(`   Endpoint: ${apiUrl}`);

    const response = await pairWorkstation(cleanToken, {
      workstation_guid: workstationGuid,
      public_key_hex: publicKeyHex,
      key_algorithm: 'ed25519',
      key_storage: keyStorage,
      hostname: os.hostname(),
      platform: os.platform(),
      arch: os.arch(),
    });

    if (response.status !== 200 && response.status !== 201) {
      printPairHttpError(response.status, response.body);
      process.exit(1);
    }

    const username = String(response.body.username || 'developer');
    const pairedGuid = String(response.body.workstation_guid || workstationGuid);

    saveConfig({
      apiKey: cleanToken,
      username,
      publicKeyHex,
      keyStorage,
      workstationGuid: pairedGuid,
      ...(fallbackPrivateKeyHex ? { privateKeyHex: fallbackPrivateKeyHex } : {}),
      apiUrl,
      pairedAt: new Date().toISOString(),
    });

    if (records.length > 0 && historyChoice === 'n') {
      const headRes = await getChainHead(pairedGuid);
      const serverHead =
        headRes.status === 200 && headRes.body.chain_head
          ? String(headRes.body.chain_head)
          : readSyncState().server_head || 'GENESIS';
      const afterHead = pendingAfterHead(records, serverHead);
      if (Array.isArray(afterHead) && afterHead.length > 0) {
        markLocalOnly(afterHead.map((r) => r.record_hash));
        console.log(
          'Existing records will be sent as hash links only. Content cannot be uploaded in full later because the chain will already have advanced.'
        );
      }
    }

    console.log(`\nWorkstation paired. Welcome, @${username}.`);
    clearSyncBlock();
    requestBackgroundSync();
    process.exit(0);
  } catch (err: any) {
    console.error(`Pairing failed. Retry in a moment.`);
    process.exit(1);
  }
}
