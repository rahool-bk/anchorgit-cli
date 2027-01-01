#!/usr/bin/env node
import { Command, Option } from 'commander';
import { handleDecide } from './commands/decide.js';
import { handlePair } from './commands/pair.js';
import { handleStandup } from './commands/standup.js';
import { handleContext } from './commands/context.js';
import { handlePr } from './commands/pr.js';
import { handleWhoami } from './commands/whoami.js';
import { handleLog } from './commands/log.js';
import { handleSync } from './commands/sync.js';
import { handleInit } from './commands/init.js';
import { version } from '../package.json';

const program = new Command();

program
  .name('anchor')
  .description('AnchorGit - Tamper-Evident Decision Ledger for Developers (Open Source)')
  .version(version)
  .addHelpText('after', `

💡 How & When to Use AnchorGit in your Daily Workflow:

  1. Log a trade-off or decision before committing/pushing:
     $ anchor decide "Switched session storage to Redis for scaling; accepted ~2ms network latency penalty."

  2. Verify privacy-preserving security payload (no source code is sent):
     $ anchor decide "Refactored payment gateway retry logic" --dry-run

  3. Generate your morning standup summary from recent decision logs:
     $ anchor standup

  4. Pair with your team workspace on anchorgit.com:
     $ anchor pair <your-api-key>
`);

program
  .command('pair [token]')
  .description('Pair workstation locally or with AnchorGit Cloud')
  .option('--send-history', 'Upload existing local records in full after pairing')
  .option('--no-history', 'Send hash links only for existing local records')
  .action((token?: string, options?: { sendHistory?: boolean; history?: boolean }) => {
    const noHistory = options?.history === false;
    handlePair(token, { sendHistory: options?.sendHistory, noHistory });
  });

program
  .command('decide')
  .description('Record the WHY (architectural trade-offs, design choices, or AI steering) for your current code changes')
  .argument('<message>', 'Brief summary of why you made this change or what trade-off was accepted')
  .option('--dry-run', 'Print the exact tamper-evident JSON payload to stdout without sending anywhere')
  .option('-c, --category <type>', 'Category of decision (e.g. architecture, ai-steering, security)', 'architecture')
  .option('-d, --deliberation <seconds>', 'Deliberation focus time in seconds', '0')
  .addOption(
    // Hidden flag consumed by the VS Code extension.
    // Allows the extension to attest that deliberation_seconds was recorded
    // passively by the IDE timer, rather than manually declared by the user.
    // Not shown in --help to keep the user-facing CLI surface clean.
    new Option(
      '--source <source>',
      'Provenance source for deliberation time (set by the VS Code extension)'
    ).hideHelp()
  )
  .addHelpText('after', `
    Examples:
      $ anchor decide "Switched session store to Redis cluster for multi-region scale"
      $ anchor decide "Overrode LLM recommendation to use raw SQL for 10x throughput"

    💡 When to Notarize:
      • DO: Architectural trade-offs, AI course corrections, security shifts, breaking schema changes.
      • SKIP: Typo fixes, CSS tweaks, linting, or routine dependency updates.
    `)
  .action((message, options) => {
    handleDecide(message, options);
  });

program
  .command('context [path]')
  .description('Query historical decision context for a specific file or path')
  .option('--limit <n>', 'Maximum number of decisions to show', '10')
  .option('--since <date>', 'Only show decisions on or after this date')
  .option('--json', 'Output results as JSON')
  .action((targetPath, options) => {
    handleContext(targetPath, options);
  });

program
  .command('pr')
  .description('Generate an intent-first Pull Request Decision Brief for code reviewers')
  .action(() => {
    handlePr();
  });

program
  .command('standup')
  .description('Generate a 24-hour engineering impact summary from signed decision logs')
  .action(() => {
    handleStandup();
  });

program
  .command('log')
  .description('Display formatted decision ledger history')
  .action(() => {
    handleLog();
  });

program
  .command('whoami')
  .description('Display currently paired developer identity and public profile link')
  .action(handleWhoami);

program
  .command('sync')
  .description('Send pending ledger records to the cloud, or print sync status')
  .option('--background', 'Run without printing; used by the one-shot post-decide process')
  .option('--status', 'Print local head, server head, pending and local-only counts')
  .action((options: { background?: boolean; status?: boolean }) => {
    handleSync(options);
  });

program
  .command('init')
  .description('Configure AI tool rules to prompt decision logging (requires human approval)')
  .option('-y, --yes', 'Skip interactive confirmation prompt')
  .option('--dry-run', 'Preview planned changes without writing any files')
  .option('--local', 'Hide generated rule files from Git via .git/info/exclude')
  .option('--remove', 'Remove the AnchorGit rule block from detected files')
  .action(async (options) => {
    try {
      await handleInit(options);
    } catch (err: any) {
      console.error(`❌ ${err.message}`);
      process.exit(1);
    }
  });

program.parse(process.argv);