import { readLedger, getResolvedDecisions } from '../core/ledger.js';
import { linkPendingCommitsThenSync } from '../core/sync.js';

export async function handleStandup() {
  try {
    await linkPendingCommitsThenSync();
    const entries = getResolvedDecisions(readLedger());

    if (entries.length === 0) {
      console.log('\n⚓ No decision history found. Run `anchor decide "..."` to start recording.');
      return;
    }

    // Filter decisions made in the last 24 hours
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const recent = entries.filter((e: any) => new Date(e.timestamp) >= oneDayAgo);

    console.log(`\n📊 Yesterday's Signed Engineering Impact & Decisions:`);
    console.log('═'.repeat(60));

    if (recent.length === 0) {
      console.log('   No architectural decisions notarized in the last 24 hours.');
      console.log('   Showing last 3 overall decisions:\n');
      entries.slice(-3).forEach((e) => {
        const sha = e.resolved_commit_sha === 'uncommitted' ? 'uncommitted' : e.resolved_commit_sha.substring(0, 7);
        console.log(`   • [${sha}] ${e.decision_summary} (+${e.lines_added}/-${e.lines_deleted} LOC)`);
      });
      return;
    }

    recent.forEach((e) => {
      const sha = e.resolved_commit_sha === 'uncommitted' ? 'uncommitted' : e.resolved_commit_sha.substring(0, 7);
      const sig = (e.ed25519_signature || e.hmac_signature || '').substring(0, 12);
      console.log(`   • [${sha}] ${e.decision_summary}`);
      console.log(`     └─ Scope: +${e.lines_added} / -${e.lines_deleted} LOC | Sign: ${sig ? sig + '...' : 'none'}`);
    });

    console.log('═'.repeat(60));
    console.log(`✨ Total Impact: ${recent.length} Notarized Architectural Decisions.`);

  } catch (error: any) {
    console.error(`❌ Error generating standup: ${error.message}`);
  }
}
