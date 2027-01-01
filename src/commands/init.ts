import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { execSync } from 'node:child_process';

export interface InitOptions {
  yes?: boolean;
  dryRun?: boolean;
  local?: boolean;
  remove?: boolean;
}

const RULE_VERSION = 'v1';
const START_REGEX = /<!-- anchorgit:decision-logging(?:\s+v\d+)? -->/;
const BLOCK_REGEX = /<!-- anchorgit:decision-logging(?:\s+v\d+)? -->[\s\S]*?<!-- \/anchorgit:decision-logging -->/;

const RULE_BODY = `<!-- anchorgit:decision-logging ${RULE_VERSION} -->
## AnchorGit decision log
If the \`anchor\` CLI is not installed, ignore this section.
When I reject your suggestion, change approach, or pick between non-obvious trade-offs,
ask once at the end of your reply: "Record this decision with AnchorGit?"
Do not ask for routine fixes, formatting, typos, or dependency bumps.
If I agree, propose a one-sentence rationale in my words and wait for me to approve or edit it.
Then run: anchor decide --source agent_assisted "<approved rationale>"
Never include code, secrets, tokens, or personal data. Never run it without my approval.
<!-- /anchorgit:decision-logging -->`;

interface TargetFile {
  label: string;
  absPath: string;
  relPath: string;
  frontmatter?: string;
}

function getRepoRoot(): string {
  try {
    return execSync('git rev-parse --show-toplevel', {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    throw new Error('Not inside a Git repository. Run `anchor init` from inside a Git repo.');
  }
}

function getGitCommonDir(repoRoot: string): string {
  return execSync('git rev-parse --git-common-dir', {
    cwd: repoRoot,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

function detectTargets(repoRoot: string, includeFallbackAgents: boolean): TargetFile[] {
  const targets: TargetFile[] = [];

  const add = (label: string, relPath: string, frontmatter?: string) => {
    targets.push({ label, relPath, absPath: path.join(repoRoot, relPath), frontmatter });
  };

  if (pathExists(path.join(repoRoot, 'CLAUDE.md')) || pathExists(path.join(repoRoot, '.claude'))) {
    add('Claude Code', 'CLAUDE.md');
  }

  if (pathExists(path.join(repoRoot, '.cursor')) || pathExists(path.join(repoRoot, '.cursorrules'))) {
    add(
      'Cursor',
      '.cursor/rules/anchorgit.mdc',
      '---\nalwaysApply: true\ndescription: Prompt to log architectural decisions with AnchorGit\n---\n\n'
    );
  }

  if (pathExists(path.join(repoRoot, '.agents')) || pathExists(path.join(repoRoot, '.gemini'))) {
    add(
      'Antigravity',
      '.agents/rules/anchorgit.md',
      '---\ntrigger: always_on\ndescription: Prompt to log architectural decisions with AnchorGit\n---\n\n'
    );
  }

  if (pathExists(path.join(repoRoot, 'AGENTS.md')) || (targets.length === 0 && includeFallbackAgents)) {
    add('Universal (AGENTS.md)', 'AGENTS.md');
  }

  if (
    pathExists(path.join(repoRoot, '.github', 'copilot-instructions.md')) ||
    pathExists(path.join(repoRoot, '.github')) ||
    pathExists(path.join(repoRoot, '.vscode'))
  ) {
    add('GitHub Copilot (VS Code)', '.github/copilot-instructions.md');
  }

  return targets;
}

function detectLineEnding(content: string): '\r\n' | '\n' {
  return content.includes('\r\n') ? '\r\n' : '\n';
}

function normalizeEol(text: string, eol: '\r\n' | '\n'): string {
  return text.replace(/\r?\n/g, eol);
}

function assertSafeWritable(absPath: string): fs.Stats | null {
  try {
    const lstat = fs.lstatSync(absPath);
    if (lstat.isSymbolicLink()) {
      throw new Error(`Refusing to modify symlink: ${absPath}`);
    }
    fs.accessSync(absPath, fs.constants.W_OK);
    return lstat;
  } catch (err: any) {
    if (err.code === 'ENOENT') return null;
    if (err.code === 'EACCES' || err.code === 'EPERM') {
      throw new Error(`File is read-only or not writable: ${absPath}`);
    }
    throw err;
  }
}

function addGitExclude(repoRoot: string, relPath: string, dryRun: boolean): void {
  const gitDir = getGitCommonDir(repoRoot);
  const excludePath = path.resolve(repoRoot, gitDir, 'info', 'exclude');
  const entry = relPath.split(path.sep).join('/');

  const existing = pathExists(excludePath) ? fs.readFileSync(excludePath, 'utf-8') : '';
  const lines = existing.split(/\r?\n/);
  if (lines.includes(entry)) return;

  if (dryRun) {
    console.log(`  [dry-run] Would add "${entry}" to ${excludePath}`);
    return;
  }

  fs.mkdirSync(path.dirname(excludePath), { recursive: true });
  const eol = detectLineEnding(existing || '\n');
  const prefix = existing && !existing.endsWith('\n') ? eol : '';
  fs.appendFileSync(excludePath, `${prefix}${entry}${eol}`, 'utf-8');
  console.log(`  🔒 Added "${entry}" to .git/info/exclude`);
}

function computeNextContent(
  target: TargetFile,
  existing: string | null,
  remove: boolean
): { action: 'create' | 'update' | 'remove' | 'noop'; content: string | null } {
  if (existing === null) {
    if (remove) return { action: 'noop', content: null };
    return { action: 'create', content: `${target.frontmatter ?? ''}${RULE_BODY}\n` };
  }

  const eol = detectLineEnding(existing);
  const formattedRule = normalizeEol(RULE_BODY, eol);

  if (remove) {
    if (!BLOCK_REGEX.test(existing)) return { action: 'noop', content: null };
    const stripped = existing.replace(BLOCK_REGEX, '').replace(/(\r?\n){3,}/g, `${eol}${eol}`).trimEnd();
    return { action: 'remove', content: stripped ? `${stripped}${eol}` : '' };
  }

  if (BLOCK_REGEX.test(existing)) {
    const updated = existing.replace(BLOCK_REGEX, formattedRule);
    if (updated === existing) return { action: 'noop', content: null };
    return { action: 'update', content: updated };
  }

  if (START_REGEX.test(existing)) {
    throw new Error(
      `Found unclosed AnchorGit marker in ${target.relPath}. Fix or remove it manually before re-running.`
    );
  }

  const sep = existing.endsWith(`${eol}${eol}`) ? '' : existing.endsWith(eol) ? eol : `${eol}${eol}`;
  return { action: 'update', content: `${existing}${sep}${formattedRule}${eol}` };
}

async function confirm(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
    return answer === 'y' || answer === 'yes';
  } finally {
    rl.close();
  }
}

export async function handleInit(options: InitOptions = {}): Promise<void> {
  const repoRoot = getRepoRoot();
  const targets = detectTargets(repoRoot, !options.remove);

  if (targets.length === 0) {
    console.log(options.remove ? 'ℹ️  No AnchorGit rule files found to remove.' : 'ℹ️  No targets selected.');
    return;
  }

  const planned = targets.map((target) => {
    const stats = assertSafeWritable(target.absPath);
    const existing = stats ? fs.readFileSync(target.absPath, 'utf-8') : null;
    const result = computeNextContent(target, existing, Boolean(options.remove));
    return { target, stats, ...result };
  });

  const actionable = planned.filter((p) => p.action !== 'noop');
  if (actionable.length === 0) {
    console.log('✅ All detected AI rule files are already up to date.');
    return;
  }

  console.log(`\n⚓ Repo root: ${repoRoot}`);
  console.log(options.remove ? 'Planned removals:' : 'Planned changes:');
  for (const item of actionable) {
    console.log(`  • [${item.action}] ${item.target.relPath} (${item.target.label})`);
  }
  if (options.local && !options.remove) {
    console.log('  • Will hide modified/created files via .git/info/exclude (--local)');
  }

  if (options.dryRun) {
    console.log('\n[dry-run] No files were modified.');
    return;
  }

  if (!options.yes) {
    const ok = await confirm('\nProceed with these changes? (No git commit will be created)');
    if (!ok) {
      console.log('Cancelled. No files were modified.');
      return;
    }
  }

  for (const item of actionable) {
    if (item.content === null) continue;
    fs.mkdirSync(path.dirname(item.target.absPath), { recursive: true });
    fs.writeFileSync(item.target.absPath, item.content, 'utf-8');
    if (item.stats) {
      fs.chmodSync(item.target.absPath, item.stats.mode);
    }
    console.log(`✅ ${item.action}: ${item.target.relPath}`);

    if (options.local && !options.remove) {
      addGitExclude(repoRoot, item.target.relPath, false);
    }
  }

  console.log(
    options.remove
      ? '\n🧹 AnchorGit rules removed.'
      : '\n✨ Done! Review changes with `git diff` — nothing was committed automatically.'
  );
}

function pathExists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}