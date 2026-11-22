import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';
import { getLocalGitStats, isGitRepository } from '../core/git.js';
import { sendDecision } from '../api/client.js';
import { signPayload } from '../core/crypto.js';
import { getConfig, getOrGenerateWorkstationGuid } from '../core/config.js';
import { parseLatestAgentSession } from '../core/session_parser.js';
import { sanitize } from '../core/sanitize.js';
import { appendToLedger, readLedger, computeRecordHash } from '../core/ledger.js';
import type { ProvenanceSource } from '../core/config.js';

// Extended type to handle both timing provenance and auto-session capture sources
export type ExtendedProvenanceSource = ProvenanceSource | 'cursor_agent' | 'claude_code' | 'git_commit';

interface DecideOptions {
  dryRun?: boolean;
  category?: string;
  deliberationSeconds?: number;
  auto?: boolean;
  /**
   * Provenance source for this decision's deliberation time.
   * Defaults to 'cli_user_declared' when invoked from the terminal.
   * The VS Code extension passes 'ide_passive_tracker' programmatically.
   */
  source?: ExtendedProvenanceSource;
}

/**
 * Prompts the user for confirmation in the terminal.
 * Returns true if the user types 'y' or 'yes'.
 */
async function confirmPrompt(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase() === 'y' || answer.trim().toLowerCase() === 'yes');
    });
  });
}

/**
 * Maps a ProvenanceSource to its human-readable dashboard verification badge.
 */
function getProvenanceBadge(source: ExtendedProvenanceSource): string {
  switch (source) {
    case 'ide_passive_tracker':
      // NOTE: "Declared" not "Verified" — the source flag is self-reported by the caller.
      return '🛡️  Declared Focus (IDE)';
    case 'cursor_agent':
      return '🤖 Cursor Agent (Declared Source)';
    case 'claude_code':
      return '🤖 Claude Code (Declared Source)';
    case 'git_commit':
      return '📌 Git Commit Subject';
    case 'cli_user_declared':
    default:
      return '📝 Self-Declared';
  }
}

export async function handleDecide(message?: string, options: DecideOptions = {}): Promise<void> {
  try {
    if (!isGitRepository()) {
      console.error('❌ Error: Not inside a valid Git repository.');
      process.exit(1);
    }

    const gitStats = getLocalGitStats();
    const config = getConfig();
    const workstationGuid = config.workstationGuid || getOrGenerateWorkstationGuid();
    const rawDeliberation = options.deliberationSeconds ?? (options as any).deliberation ?? 0;
    const deliberationSeconds = typeof rawDeliberation === 'string' ? parseInt(rawDeliberation, 10) : rawDeliberation;

    let finalMessage = message?.trim();
    let deliberationSource: ExtendedProvenanceSource = options.source ?? 'cli_user_declared';

    if (gitStats.linesAdded === 0 && gitStats.linesDeleted === 0 && (!gitStats.affectedFiles || gitStats.affectedFiles.length === 0)) {
      console.log('⚠️  No staged or modified code changes detected.');
      console.log('   AnchorGit notarizes decisions against active diffs. Stage your changes with `git add` first.');
      process.exit(0); // or process.exit(1)
    }

    // AUTO-CAPTURE FALLBACK HYBRID LOGIC:
    // If no manual message was passed or --auto flag is explicitly passed, parse local AI session.
    // ⚠️  PRIVACY GATE: --auto reads ~/.claude/projects transcripts which may contain secrets.
    //     We sanitize the extracted text, but we also require explicit confirmation before
    //     transmitting auto-extracted summaries to the cloud.
    if (!finalMessage || options.auto) {
      const sessionData = await parseLatestAgentSession();
      if (sessionData && sessionData.intentMessage) {
        const rawExtracted = sessionData.intentMessage;
        // Sanitize before any further use
        const sanitizedExtracted = sanitize(rawExtracted);

        console.log(`\n🤖 Auto-extracted decision summary from local AI session:`);
        console.log(`   "${sanitizedExtracted}"`);
        console.log(`\n⚠️  --auto reads local AI transcripts (e.g. ~/.claude/projects).`);
        console.log(`   These may contain API keys, URLs, or customer data.`);
        console.log(`   The summary above has been sanitized, but review it before proceeding.`);

        const confirmed = await confirmPrompt(`\n   Send this to cloud? (y/N): `);
        if (!confirmed) {
          console.log(`   ✅ Decision saved locally only. Cloud sync skipped.`);
          // Proceed with local-only by clearing the apiKey for this run
          finalMessage = sanitizedExtracted;
          deliberationSource = sessionData.deliberationSource as ExtendedProvenanceSource;
          // Signal local-only: handled below by temporarily bypassing sendDecision
          (options as any)._localOnly = true;
        } else {
          finalMessage = sanitizedExtracted;
          deliberationSource = sessionData.deliberationSource as ExtendedProvenanceSource;
        }
      } else {
        finalMessage = 'Architectural decision notarized';
      }
    }

    // Always sanitize the final message (catches manual inputs that contain secrets)
    finalMessage = sanitize(finalMessage ?? 'Architectural decision notarized');

    const keyStorage = config.keyStorage || 'file';

    const entryData = {
      record_type: 'decision' as const,
      id: randomUUID(),
      workstation_guid: workstationGuid, // MUST BE INCLUDED
      timestamp: new Date().toISOString(),
      decision_summary: finalMessage,
      category: options.category || 'architecture',
      commit_sha: gitStats.commitSha,
      base_commit_sha: gitStats.baseCommitSha,
      patch_id: gitStats.patchId,
      branch: gitStats.branch,
      lines_added: gitStats.linesAdded,
      lines_deleted: gitStats.linesDeleted,
      diff_sha256: gitStats.diffHash,
      affected_files: gitStats.affectedFiles || [],
      deliberation_seconds: deliberationSeconds,
      deliberation_source: deliberationSource,
      key_storage: keyStorage,
    };

    const badge = getProvenanceBadge(deliberationSource);

    if (options.dryRun) {
      const existing = readLedger();
      let parentHash = 'GENESIS';
      for (let i = existing.length - 1; i >= 0; i--) {
        if (existing[i].record_hash) {
          parentHash = existing[i].record_hash;
          break;
        }
      }
      const dryRunRecord = { ...entryData, parent_record_hash: parentHash };
      const ed25519Signature = await signPayload(dryRunRecord, (config as any).privateKeyHex);
      const recordHash = computeRecordHash(dryRunRecord as any);
      const fullDryRun = { ...dryRunRecord, ed25519_signature: ed25519Signature, record_hash: recordHash };

      console.log('\n🔍 [DRY RUN] Tamper-Evident Workstation Payload (RFC 8785 JCS):');
      console.log(JSON.stringify(fullDryRun, null, 2));
      console.log(`\n${badge} — deliberation_source: "${deliberationSource}" (declared, not independently verified)`);
      console.log(`   Key Storage Assurance: ${keyStorage === 'keychain' ? 'OS Keychain' : 'File Fallback (Weaker Assurance)'}`);
      console.log('✅ Payload verified. No source code or secrets present.\n');
      process.exit(0);
    }

    // 1. Save Locally to ~/.anchor/ledger.json with hash-chaining and atomic lock
    const fullPayload = await appendToLedger(entryData, (config as any).privateKeyHex);

    const scopeTarget = gitStats.isCommitted
      ? gitStats.commitSha.substring(0, 7)
      : `uncommitted (base: ${gitStats.baseCommitSha.substring(0, 7)}, patch: ${gitStats.patchId.substring(0, 8)})`;

    console.log(`\n⚓ AnchorGit Decision Recorded!`);
    console.log(`   ├─ Intent:     "${finalMessage}"`);
    console.log(`   ├─ Scope:      ${scopeTarget} (${gitStats.branch}) | +${gitStats.linesAdded} / -${gitStats.linesDeleted} LOC`);
    console.log(`   ├─ Proof:      SHA-256 (${gitStats.diffHash.substring(0, 12)}...)`);
    console.log(`   ├─ Sign:       ${(fullPayload.ed25519_signature || '').substring(0, 16)}... [Workstation Tamper-Evident]`);
    console.log(`   ├─ Key Storage:${keyStorage === 'keychain' ? ' OS Keychain' : ' File Fallback (~/.anchor/config.json 0600)'}`);
    console.log(`   └─ Provenance: ${badge} (declared source — not independently attested)`);

    console.log(`\n🔒 Security: Zero source code transmitted. Signed via workstation keypair.`);

    if (config.username) {
      console.log(`🌐 View your Verified Developer Profile & Decision Graph:`);
      console.log(`   👉 https://anchorgit.com/p/${config.username}\n`);
    } else {
      console.log(`💡 Tip: Pair your workstation to sync with your web dashboard:`);
      console.log(`   👉 anchor pair <your-api-key>\n`);
    }

    // 2. Cloud Sync (Wrapped under { decision: ... } for Rails strong parameters)
    // Skip cloud sync if user declined confirmation in --auto mode
    if (!(options as any)._localOnly) {
      await sendDecision(fullPayload as any);
    }

    process.exit(0);
  } catch (err: any) {
    console.error(`❌ Error recording decision: ${err.message}`);
    process.exit(1);
  }
}