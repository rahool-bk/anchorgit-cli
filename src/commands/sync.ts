import { getConfig, getOrGenerateWorkstationGuid } from '../core/config.js';
import { getChainHead } from '../api/client.js';
import { pendingAfterHead, recordSyncStatusLine, runSyncQueue } from '../core/sync.js';
import { readLedger } from '../core/ledger.js';
import { readSyncState } from '../core/sync-state.js';

export interface SyncCommandOptions {
  background?: boolean;
  status?: boolean;
}

export async function handleSync(options: SyncCommandOptions = {}): Promise<void> {
  if (options.status) {
    const config = getConfig();
    const guid = config.workstationGuid || getOrGenerateWorkstationGuid();
    const localRecords = readLedger();
    const localHead =
      [...localRecords].reverse().find((r) => r.record_hash)?.record_hash || 'GENESIS';
    const state = readSyncState();

    let serverHead = state.server_head || 'unknown';
    let online = false;
    if (config.apiKey) {
      const res = await getChainHead(guid);
      if (res.status === 200 && res.body.chain_head) {
        serverHead = String(res.body.chain_head);
        online = true;
      }
    }

    console.log(`Local head: ${localHead}`);
    if (!online) {
      console.log(`Server head: ${serverHead} (cached)`);
    } else {
      console.log(`Server head: ${serverHead}`);
      const pending = pendingAfterHead(localRecords, serverHead);
      if (pending === 'missing_head') {
        console.log('Server head not found in local ledger (chain divergence)');
      } else {
        console.log(`Pending: ${pending.length}`);
      }
    }
    console.log(`Local-only: ${state.local_only.length}`);
    console.log(`Blocked: ${state.blocked || 'none'}`);
    console.log(`Last error: ${state.last_error || 'none'}`);
    process.exit(0);
  }

  const result = await runSyncQueue({ background: Boolean(options.background) });
  if (!options.background) {
    const paused = recordSyncStatusLine();
    if (paused) {
      console.log(paused);
    }
  }
  process.exit(result.exitCode);
}
