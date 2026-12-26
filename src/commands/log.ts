import { readLedger, verifyLedgerChain, LedgerRecord, CommitLinkRecord, DecisionRecord } from '../core/ledger.js';
import { linkPendingCommitsThenSync, recordCloudStatus, recordSyncStatusLine } from '../core/sync.js';

export async function handleLog(): Promise<void> {
  try {
    await linkPendingCommitsThenSync();

    const entries = readLedger();

    if (!Array.isArray(entries) || entries.length === 0) {
      console.log('\n⚓ No decision history found. Run `anchor decide "..."` to record your first decision.\n');
      return;
    }

    const chainStatus = verifyLedgerChain(entries);
    const paused = recordSyncStatusLine();
    if (paused) {
      console.log(`\n${paused}`);
    }

    console.log(`\n⚓ AnchorGit Decision Ledger (${entries.length} records):`);
    if (chainStatus.valid) {
      console.log(`🔒 Chain Integrity: ✅ Tamper-evident hash chain valid (RFC 8785)`);
    } else {
      console.log(`🔒 Chain Integrity: ⚠️ ${chainStatus.reason}`);
    }
    console.log('═'.repeat(70));

    // Build link lookup
    const linkMap = new Map<string, string>();
    for (const r of entries) {
      if (r.record_type === 'commit_link') {
        const link = r as CommitLinkRecord;
        linkMap.set(link.target_decision_id, link.commit_sha);
      }
    }

    entries.forEach((e: LedgerRecord, idx: number) => {
      const date = e.timestamp ? new Date(e.timestamp).toLocaleString() : 'N/A';
      const sig = e.ed25519_signature || e.hmac_signature;
      const storageTag = e.key_storage === 'file' ? ' [File: Weaker Assurance]' : '';

      if (e.record_type === 'commit_link') {
        const link = e as CommitLinkRecord;
        console.log(`${idx + 1}. 🔗 [COMMIT LINK] -> ${link.commit_sha.substring(0, 7)} - ${date}`);
        console.log(`   Target ID: ${link.target_decision_id}`);
        console.log(`   Patch-ID:  ${link.target_patch_id.substring(0, 12)}...`);
        if (sig) {
          console.log(`   Sign:      ${sig.substring(0, 16)}... [Workstation Attestation]${storageTag}`);
        }
        if (e.record_hash) {
          console.log(`   Chain:     ${e.record_hash.substring(0, 12)}... (parent: ${e.parent_record_hash.substring(0, 8)}...)`);
          console.log(`   Cloud:     ${recordCloudStatus(e.record_hash)}`);
        }
      } else {
        const d = e as DecisionRecord;
        const linkedCommit = linkMap.get(d.id);
        const shaDisplay = linkedCommit
          ? `${linkedCommit.substring(0, 7)} (linked post-commit)`
          : (d.commit_sha === 'uncommitted' ? 'uncommitted' : (d.commit_sha ? d.commit_sha.substring(0, 7) : 'N/A'));
        const branch = d.branch || 'unknown';
        const category = d.category || 'architecture';

        console.log(`${idx + 1}. ⚓ [${shaDisplay}] (${branch}) [${category}] - ${date}`);
        console.log(`   Intent:    "${d.decision_summary}"`);
        if (sig) {
          console.log(`   Sign:      ${sig.substring(0, 16)}... [Workstation Tamper-Evident]${storageTag}`);
        }
        if (d.patch_id) {
          console.log(`   Patch-ID:  ${d.patch_id.substring(0, 12)}...`);
        }
        if (d.diff_sha256) {
          console.log(`   Diff Hash: SHA-256 (${d.diff_sha256.substring(0, 12)}...)`);
        }
        if (d.record_hash) {
          console.log(`   Chain:     ${d.record_hash.substring(0, 12)}... (parent: ${d.parent_record_hash.substring(0, 8)}...)`);
          console.log(`   Cloud:     ${recordCloudStatus(d.record_hash)}`);
        }
      }
      console.log('─'.repeat(70));
    });
  } catch (err: any) {
    console.error(`❌ Error reading decision ledger: ${err.message}`);
  }
}
