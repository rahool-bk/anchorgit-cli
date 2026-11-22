import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';

export interface GitStats {
  /**
   * Commit SHA:
   * - If changes are committed (clean working tree): the HEAD commit SHA.
   * - If changes are uncommitted: 'uncommitted' (binds to patchId + baseCommitSha).
   */
  commitSha: string;
  /**
   * The parent/base commit SHA at the time of notarization.
   */
  baseCommitSha: string;
  /**
   * Stable git patch-id computed via `git patch-id`.
   * Matches the patch-id that will be produced once the diff is committed.
   */
  patchId: string;
  branch: string;
  linesAdded: number;
  linesDeleted: number;
  diffHash: string;
  affectedFiles: string[];
  isCommitted: boolean;
}

/**
 * Safely executes git commands using argument arrays (prevents shell injection).
 */
export function runGit(args: string[], input?: string): string {
  try {
    return execFileSync('git', args, {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'ignore'],
      input: input,
      maxBuffer: 20 * 1024 * 1024,
    });
  } catch {
    return '';
  }
}

export function isGitRepository(): boolean {
  const res = runGit(['rev-parse', '--is-inside-work-tree']);
  return res.trim() === 'true';
}

/**
 * Computes a stable git patch-id for a given diff string using `git patch-id`.
 * Falls back to SHA-256 of the diff if git patch-id produces no output.
 */
export function computePatchId(diffText: string): string {
  if (!diffText || !diffText.trim()) {
    return '';
  }
  const output = runGit(['patch-id'], diffText);
  const patchId = output.trim().split(/\s+/)[0];
  if (patchId && patchId.length >= 20) {
    return patchId;
  }
  return crypto.createHash('sha256').update(diffText).digest('hex').substring(0, 40);
}

/**
 * Attempts to link an uncommitted decision's patchId to a subsequent commit SHA.
 * Checks the last `limit` commits on the current branch.
 */
export function findCommitByPatchId(patchId: string, limit: number = 30): string | null {
  if (!patchId || patchId.length < 10) return null;

  const commitsRaw = runGit(['log', `-n`, String(limit), '--format=%H']);
  const commits = commitsRaw.split('\n').map((c) => c.trim()).filter(Boolean);

  for (const sha of commits) {
    const diff = runGit(['show', sha]);
    const commitPatchId = computePatchId(diff);
    if (commitPatchId === patchId) {
      return sha;
    }
  }

  return null;
}

export function getLocalGitStats(): GitStats {
  try {
    // 1. Current Branch & HEAD Commit SHA (invoked safely with arg arrays)
    const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD']).trim() || 'HEAD';
    const headSha = runGit(['rev-parse', 'HEAD']).trim() || '0000000000000000000000000000000000000000';

    // 2. Untracked Files Detection
    let untrackedFiles: string[] = [];
    const statusOutput = runGit(['status', '--porcelain']);
    if (statusOutput) {
      untrackedFiles = statusOutput
        .split('\n')
        .filter((line) => line.startsWith('??'))
        .map((line) => line.substring(3).trim())
        .filter(Boolean);
    }

    // 3. Tracked Diff (staged + unstaged working tree changes vs HEAD)
    let rawDiff = runGit(['diff', 'HEAD']);

    // 4. Calculate untracked files content & line count
    let untrackedContent = '';
    let untrackedLinesAdded = 0;

    for (const file of untrackedFiles) {
      try {
        if (fs.existsSync(file)) {
          const content = fs.readFileSync(file, 'utf-8');
          untrackedContent += `\n--- /dev/null\n+++ b/${file}\n` + content;
          untrackedLinesAdded += content.split('\n').length;
        }
      } catch {
        // Skip unreadable files
      }
    }

    const hasWorkingTreeChanges = rawDiff.trim().length > 0 || untrackedFiles.length > 0;
    let isCommitted = false;
    let commitSha = 'uncommitted';
    let baseCommitSha = headSha;

    // If working tree is clean, fallback to inspecting the latest commit (HEAD)
    if (!hasWorkingTreeChanges) {
      rawDiff = runGit(['show', '--format=', 'HEAD']);
      isCommitted = true;
      commitSha = headSha;
      const parentSha = runGit(['rev-parse', 'HEAD~1']).trim();
      baseCommitSha = parentSha || headSha;
    }

    // 5. Compute LOC metrics
    let linesAdded = untrackedLinesAdded;
    let linesDeleted = 0;
    const lines = rawDiff.split('\n');

    for (const line of lines) {
      if (line.startsWith('+') && !line.startsWith('+++')) {
        linesAdded++;
      } else if (line.startsWith('-') && !line.startsWith('---')) {
        linesDeleted++;
      }
    }

    // 6. List of Affected Files
    let affectedFilesRaw = '';
    if (hasWorkingTreeChanges) {
      affectedFilesRaw = runGit(['diff', 'HEAD', '--name-only']);
    } else {
      affectedFilesRaw = runGit(['show', '--name-only', '--format=', '--diff-filter=ACMRT', 'HEAD']);
    }

    const trackedAffectedFiles = affectedFilesRaw
      .split('\n')
      .map((f) => f.trim())
      .filter((f) => f.length > 0);

    const allFiles = [...trackedAffectedFiles, ...untrackedFiles].filter((f) => {
      try {
        return fs.existsSync(f) ? fs.statSync(f).isFile() : true;
      } catch {
        return true;
      }
    });

    const affectedFiles = Array.from(new Set(allFiles));

    // 7. Cryptographic Hashing and Stable Patch ID
    const fullDiffText = rawDiff + untrackedContent || `${headSha}:${branch}:${affectedFiles.join(',')}`;
    const diffHash = crypto.createHash('sha256').update(fullDiffText).digest('hex');
    const patchId = computePatchId(rawDiff) || diffHash.substring(0, 40);

    return {
      commitSha,
      baseCommitSha,
      patchId,
      branch,
      linesAdded,
      linesDeleted,
      diffHash,
      affectedFiles,
      isCommitted,
    };
  } catch (err: any) {
    throw new Error(`Failed to read Git stats: ${err.message}`);
  }
}
