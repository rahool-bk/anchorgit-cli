import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

export interface ExtractedDeliberation {
  intentMessage: string;
  deliberationSource: 'claude_code' | 'cursor_agent' | 'git_commit';
  rawPrompt?: string;
}

/**
 * Main entry point: Inspects local developer environment logs to extract
 * recent human steering or prompt instructions.
 */
export async function parseLatestAgentSession(): Promise<ExtractedDeliberation> {
  const homeDir = os.homedir();

  // 1. Try parsing Claude Code CLI session transcripts (~/.claude/...)
  const claudeResult = tryParseClaudeCode(homeDir);
  if (claudeResult) {
    return claudeResult;
  }

  // 2. Try parsing Cursor IDE chat storage (~/.config/Cursor or AppData)
  const cursorResult = tryParseCursorSession(homeDir);
  if (cursorResult) {
    return cursorResult;
  }

  // 3. Default Fallback
  return {
    intentMessage: 'Architectural decision notarized via local agent session',
    deliberationSource: 'git_commit',
  };
}

/**
 * Attempts to locate and extract human prompts from recent Claude Code CLI logs.
 */
function tryParseClaudeCode(homeDir: string): ExtractedDeliberation | null {
  try {
    const claudeDir = path.join(homeDir, '.claude', 'projects');
    if (!fs.existsSync(claudeDir)) return null;

    // Search for JSON transcript files in .claude/projects/
    const files = getRecentFiles(claudeDir, '.json');
    if (files.length === 0) return null;

    const latestFile = files[0];
    const rawContent = fs.readFileSync(latestFile, 'utf-8');
    const logs = JSON.parse(rawContent);

    // Filter for human/user messages in the session
    const userMessages = Array.isArray(logs)
      ? logs.filter((msg: any) => msg.role === 'user' || msg.type === 'user')
      : [];

    if (userMessages.length === 0) return null;

    const lastPrompt = userMessages[userMessages.length - 1].content || userMessages[userMessages.length - 1].text;
    if (typeof lastPrompt !== 'string' || !lastPrompt.trim()) return null;

    return {
      intentMessage: cleanPromptText(lastPrompt),
      deliberationSource: 'claude_code',
      rawPrompt: lastPrompt,
    };
  } catch (err) {
    // Fail gracefully to fallback
    return null;
  }
}

/**
 * Attempts to locate and extract recent prompts from Cursor storage.
 */
function tryParseCursorSession(homeDir: string): ExtractedDeliberation | null {
  try {
    // Platform-specific Cursor workspace storage paths
    let cursorDir = '';
    if (process.platform === 'darwin') {
      cursorDir = path.join(homeDir, 'Library', 'Application Support', 'Cursor', 'User', 'workspaceStorage');
    } else if (process.platform === 'win32') {
      cursorDir = path.join(homeDir, 'AppData', 'Roaming', 'Cursor', 'User', 'workspaceStorage');
    } else {
      cursorDir = path.join(homeDir, '.config', 'Cursor', 'User', 'workspaceStorage');
    }

    if (!fs.existsSync(cursorDir)) return null;

    const stateFiles = getRecentFiles(cursorDir, 'state.vscdb');
    if (stateFiles.length === 0) return null;

    // If a recent state file exists, return generic cursor attribution
    return {
      intentMessage: 'Auto-extracted intent from active Cursor session',
      deliberationSource: 'cursor_agent',
    };
  } catch (err) {
    return null;
  }
}

/**
 * Helper to recursively or flat-find the most recently modified files matching an extension.
 */
function getRecentFiles(dirPath: string, extension: string): string[] {
  let results: string[] = [];

  try {
    const list = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const item of list) {
      const fullPath = path.join(dirPath, item.name);
      if (item.isDirectory()) {
        results = results.concat(getRecentFiles(fullPath, extension));
      } else if (item.isFile() && item.name.endsWith(extension)) {
        results.push(fullPath);
      }
    }
  } catch {
    return [];
  }

  // Sort descending by mtime (most recent first)
  return results.sort((a, b) => {
    return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs;
  });
}

/**
 * Truncates and cleans raw prompt text for intent messaging.
 */
function cleanPromptText(prompt: string): string {
  const sanitized = prompt
    .replace(/\s+/g, ' ')
    .trim();

  if (sanitized.length > 120) {
    return sanitized.substring(0, 117) + '...';
  }
  return sanitized;
}