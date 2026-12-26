import { readLedger, getResolvedDecisions, type ResolvedDecision } from '../core/ledger.js';

export interface ContextOptions {
  limit?: string | number;
  since?: string;
  json?: boolean;
}

export interface ContextResultItem {
  date: string;
  category: string;
  summary: string;
  source: 'declared';
  commit_sha: string;
  matched_files: string[];
}

/**
 * Normalizes a file or directory path to a repo-relative POSIX path.
 */
export function normalizeRepoPath(p: string): string {
  return p
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/')
    .replace(/\/+$/, '');
}

function matchFilesForTarget(affectedFiles: string[], normTarget: string): string[] {
  if (!normTarget || normTarget === '.') {
    return affectedFiles;
  }
  return affectedFiles.filter((file) => {
    const normFile = normalizeRepoPath(file);
    return normFile === normTarget || normFile.startsWith(`${normTarget}/`);
  });
}

export function queryContext(
  targetPath?: string,
  options: ContextOptions = {},
  records = readLedger()
): ContextResultItem[] {
  const rawLimit = typeof options.limit === 'number' ? options.limit : parseInt(String(options.limit ?? '10'), 10);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 10;

  let sinceMs: number | null = null;
  if (options.since) {
    const parsed = Date.parse(options.since);
    if (!Number.isNaN(parsed)) {
      sinceMs = parsed;
    }
  }

  const normTarget = targetPath ? normalizeRepoPath(targetPath) : '';
  const hasTarget = normTarget.length > 0 && normTarget !== '.';

  const resolved: ResolvedDecision[] = getResolvedDecisions(records).filter((entry) => {
    const rt = (entry as unknown as { record_type?: string }).record_type;
    return rt !== 'commit_link' && rt !== 'opaque';
  });

  // Newest first (by timestamp desc, preserving reverse ledger order on ties)
  const indexed = resolved.map((entry, idx) => ({ entry, idx }));
  indexed.sort((a, b) => {
    const ta = Date.parse(a.entry.timestamp || '') || 0;
    const tb = Date.parse(b.entry.timestamp || '') || 0;
    if (tb !== ta) return tb - ta;
    return b.idx - a.idx;
  });

  const results: ContextResultItem[] = [];

  for (const { entry } of indexed) {
    if (sinceMs !== null) {
      const entryMs = Date.parse(entry.timestamp || '');
      if (Number.isNaN(entryMs) || entryMs < sinceMs) {
        continue;
      }
    }

    const files = Array.isArray(entry.affected_files) ? entry.affected_files : [];
    const matched = hasTarget ? matchFilesForTarget(files, normTarget) : files;

    if (hasTarget && matched.length === 0) {
      continue;
    }

    const sha =
      entry.resolved_commit_sha && entry.resolved_commit_sha !== 'uncommitted'
        ? entry.resolved_commit_sha.substring(0, 7)
        : 'uncommitted';

    results.push({
      date: entry.timestamp,
      category: entry.category || 'architecture',
      summary: entry.decision_summary,
      source: 'declared',
      commit_sha: sha,
      matched_files: matched,
    });

    if (results.length >= limit) {
      break;
    }
  }

  return results;
}

export async function handleContext(targetPath?: string, options: ContextOptions = {}): Promise<void> {
  try {
    const items = queryContext(targetPath, options);

    if (options.json) {
      console.log(JSON.stringify(items, null, 2));
      return;
    }

    if (items.length === 0) {
      if (targetPath) {
        console.log(`No decisions found for ${targetPath}`);
      } else {
        console.log('No decisions found.');
      }
      return;
    }

    console.log(`\n⚓ AnchorGit Decision Context ${targetPath ? `for [${targetPath}]` : '(Recent)'}:`);
    console.log('─'.repeat(65));

    for (const item of items) {
      const dateStr = new Date(item.date).toISOString().replace('T', ' ').substring(0, 19) + 'Z';
      console.log(`   • [${item.commit_sha}] (${item.category}) - ${dateStr}`);
      console.log(`     Summary: ${item.summary}`);
      console.log(`     Source:  ${item.source}`);
      console.log(`     Files:   ${item.matched_files.length > 0 ? item.matched_files.join(', ') : '(none)'}`);
      console.log('─'.repeat(65));
    }
  } catch (error: any) {
    console.error(`Error reading decision context: ${error.message}`);
  }
}
