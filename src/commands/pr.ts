import { getLocalGitStats } from '../core/git.js';
import { getConfig } from '../core/config.js';
import { readLedger, getResolvedDecisions } from '../core/ledger.js';
import { linkPendingCommitsThenSync } from '../core/sync.js';

export async function handlePr(): Promise<void> {
  try {
    await linkPendingCommitsThenSync();
    const gitStats = getLocalGitStats();
    const config = getConfig();
    const username = config.username || 'developer';

    const entries = getResolvedDecisions(readLedger());
    // Filter for current branch and deduplicate by decision_summary
    const branchEntries = entries.filter((e) => e.branch === gitStats.branch);
    const uniqueMap = new Map();
    for (const entry of branchEntries) {
      uniqueMap.set(entry.decision_summary, entry);
    }
    const recentDecisions = Array.from(uniqueMap.values()).slice(-5);

    const targetCommitLabel = gitStats.isCommitted
      ? gitStats.commitSha.substring(0, 7)
      : `uncommitted (base: ${gitStats.baseCommitSha.substring(0, 7)})`;

    const prMarkdown = `## ⚓ AnchorGit Architectural Decision Brief

> 🔒 **Tamper-Evident Workstation Notarization:** Signatures are workstation-bound. Zero proprietary source code ingested or transmitted.
> _Note: These records are supporting evidence for audits; they are not a certification or compliance guarantee._

### 📊 Cryptographic Provenance & Change Scope
| Metric | Value | Audit Reference |
| :--- | :--- | :--- |
| **Target Commit & Branch** | \`${gitStats.branch}\` (\`${targetCommitLabel}\`) | **SOC 2 CC8.1** (Change Management) |
| **Cumulative Scope** | \`+${gitStats.linesAdded} / -${gitStats.linesDeleted} LOC\` | **ISO 27001 A.12.1.2** (Capacity & Scope) |
| **Files Modified** | \`${gitStats.affectedFiles ? gitStats.affectedFiles.length : 0} files\` | Audit Trail (Scope Validation) |
| **Workstation Attestation** | Ed25519 Signature (Workstation Bound) | Tamper-Evidence (Declared Workstation) |
| **Segregation of Duties** | Enforced via GitHub Branch Rules | **SOC 2 CC6.8** (Author ≠ Approver) |

---

### 🎯 Notarized Architectural Intent & Trade-offs

${recentDecisions.length > 0
        ? recentDecisions
          .map(
            (d, idx) => `#### ${idx + 1}. "${d.decision_summary}"
* **Diff Checksum:** \`SHA-256 (${d.diff_sha256.substring(0, 12)}...)\`
* **Workstation Attestation:** \`Ed25519 (${(d.ed25519_signature || d.hmac_signature || '').substring(0, 16)}...)\` [Declared Source: ${d.deliberation_source || 'cli_user_declared'}]`
          )
          .join('\n\n')
        : '*No architectural decisions notarized for this branch yet. Run `anchor decide "your intent"` to attach context.*'
      }

---

### 🛡️ Audit Review Instructions

To use as supporting evidence for **SOC 2 (CC8.1)** or **ISO 27001 (A.12.1.2)** change-management reviews:

1. **Verify Non-Author Identity:** Ensure your GitHub account is **different** from commit author \`${(gitStats.isCommitted ? gitStats.commitSha : gitStats.baseCommitSha).substring(0, 7)}\`.
2. **Inspect Workstation Provenance:** Click the link below to view the workstation attestation record (tamper-evident, not independently notarized).
3. **Approve via GitHub UI:** Submit a formal "Approve" review in GitHub. GitHub's immutable audit log records the non-author approval event.

👉 **Audit Record Link:** [anchorgit.com/p/${username}](https://anchorgit.com/p/${username})`;

    console.log(`\n` + prMarkdown + `\n`);
    console.log(`💡 Tip: Paste the Markdown above directly into your Pull Request description!\n`);

    process.exit(0);
  } catch (error: any) {
    console.error(`❌ Error generating PR brief: ${error.message}`);
    process.exit(1);
  }
}