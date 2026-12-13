import { readLedger, getResolvedDecisions } from '../core/ledger.js';
import { linkPendingCommitsThenSync } from '../core/sync.js';
import type { ProvenanceSource } from '../core/config.js';

function getProvenanceBadge(source?: ProvenanceSource): string {
  switch (source) {
    case 'ide_passive_tracker':
      return '🛡️  Declared Focus (IDE)';
    case 'cli_user_declared':
      return '📝 Self-Declared';
    default:
      return '🔹 Unknown';
  }
}

export async function handleContext(targetPath?: string) {
  try {
    await linkPendingCommitsThenSync();
    const entries = getResolvedDecisions(readLedger());

    if (entries.length === 0) {
      console.log('\n⚓ No local decision history found in ~/.anchor/ledger.json.');
      console.log('   Run `anchor decide "..."` to notarize your first architectural trade-off!');
      return;
    }

    const filtered = targetPath
      ? entries.filter(e => e.affected_files?.some(f => f.includes(targetPath)))
      : entries;

    console.log(`\n⚓ AnchorGit Decision Context ${targetPath ? `for [${targetPath}]` : '(All Projects)'}:`);
    console.log('─'.repeat(65));

    if (filtered.length === 0) {
      console.log(`   No signed architectural decisions recorded specifically for "${targetPath}".`);
      return;
    }

    filtered.slice(-5).reverse().forEach(entry => {
      const badge = getProvenanceBadge(entry.deliberation_source as any);
      const sha = entry.resolved_commit_sha === 'uncommitted' ? 'uncommitted' : entry.resolved_commit_sha.substring(0, 7);
      console.log(`   • [${sha}] (${entry.branch}) - ${new Date(entry.timestamp).toLocaleString()}`);
      console.log(`     Intent:     "${entry.decision_summary}"`);
      console.log(`     Provenance: ${badge}`);
      const sig = entry.ed25519_signature || entry.hmac_signature;
      if (sig) {
        console.log(`     Sign:       ${sig.substring(0, 16)}... [Workstation Tamper-Evident]`);
      }
      console.log(`     Scope:      +${entry.lines_added} / -${entry.lines_deleted} LOC`);
      console.log('─'.repeat(65));
    });

  } catch (error: any) {
    console.error(`❌ Error reading decision context: ${error.message}`);
  }
}
