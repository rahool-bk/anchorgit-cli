import { getConfig, KeyStorageType } from '../core/config.js';
import type { ProvenanceSource } from '../core/config.js';

export interface DecisionPayload {
  id?: string;
  record_type?: 'decision' | 'commit_link';
  workstation_guid?: string;
  timestamp: string;
  decision_summary: string;
  category?: string;
  deliberation_seconds?: number;
  deliberation_source: ProvenanceSource;
  commit_sha: string;
  base_commit_sha?: string;
  patch_id?: string;
  branch: string;
  lines_added: number;
  lines_deleted: number;
  diff_sha256: string;
  key_storage?: KeyStorageType;
  parent_record_hash?: string;
  record_hash?: string;
  ed25519_signature?: string;
  hmac_signature?: string;
  affected_files?: string[];
}

export async function sendDecision(payload: DecisionPayload): Promise<boolean> {
  const config = getConfig();

  // If the user hasn't run `anchor pair <api-key>`, skip cloud sync silently
  if (!config.apiKey) {
    console.log(`🔒 Local Notary Mode Active: Decision saved to ~/.anchor/ledger.json`);
    console.log(`💡 Tip: Pair your workstation to sync with your web dashboard:`);
    console.log(`   👉 anchor pair <your-api-key>\n`);
    return false;
  }

  const apiUrl = config.apiUrl || process.env.ANCHORGIT_API_URL || 'https://api.anchorgit.com';
  try {
    const response = await fetch(`${apiUrl}/api/v1/decide`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${config.apiKey}`,
        'User-Agent': 'AnchorGit-CLI/0.1.4',
      },
      // Wrap payload under `decision` key
      body: JSON.stringify({
        decision: payload,
      }),
    });

    if (response.status === 409) {
      console.warn('\n⚠️  Cloud Sync Conflict: Remote vault detected chain divergence or fork.');
      console.warn('   The parent_record_hash does not match the latest registered chain head.');
      return false;
    }

    if (!response.ok) {
      throw new Error(`HTTP error ${response.status}`);
    }

    console.log(`🌐 Cloud Sync Active: Decision notarized and synced with @${config.username || 'developer'}`);
    console.log(`   👉 https://anchorgit.com/p/${config.username || 'developer'}\n`);
    return true;
  } catch (error: any) {
    console.log('\nℹ️  Cloud Sync Skipped: Backend API currently offline or unreachable.');
    console.log('   (Local decision record saved successfully)\n');
    return false;
  }
}
