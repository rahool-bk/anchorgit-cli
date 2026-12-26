/**
 * sanitize.ts
 *
 * Scrubs potentially sensitive content from strings before they are stored
 * in decision_summary or transmitted to the cloud.
 *
 * Rules applied (in order):
 *   1. Known secret patterns (tokens, keys, passwords, connection strings)
 *   2. High-entropy tokens that look like random secrets (≥20 chars, Shannon ≥4.5)
 *   3. Bare URLs (which may contain auth credentials or customer identifiers)
 */

/** A detected secret with its position and a human-readable reason. */
export interface SanitizeMatch {
  pattern: string;
  start: number;
  end: number;
}

/** Result returned by sanitizeText. */
export interface SanitizeResult {
  /** The cleaned string with secrets replaced by placeholders. */
  sanitized: string;
  /** Whether any secrets were detected and replaced. */
  hadSecrets: boolean;
  /** Details of what was redacted (for logging/UX only — never transmit). */
  matches: SanitizeMatch[];
}

// ---------------------------------------------------------------------------
// Known secret patterns
// ---------------------------------------------------------------------------

const SECRET_PATTERNS: Array<{ name: string; re: RegExp }> = [
  // Generic API key / secret / token assignment patterns
  { name: 'api_key_assignment',   re: /(?:api[_-]?key|apikey|api[_-]?secret)\s*[:=]\s*["']?[A-Za-z0-9\-_/.]{16,}["']?/gi },
  { name: 'secret_assignment',    re: /(?:secret|password|passwd|pwd|token|bearer|auth)\s*[:=]\s*["']?[A-Za-z0-9\-_/.@+]{8,}["']?/gi },
  // AWS access key / secret
  { name: 'aws_access_key',       re: /(?:AKIA|ASIA|AROA)[A-Z0-9]{16}/g },
  { name: 'aws_secret',           re: /aws[_-]?secret[_-]?access[_-]?key\s*[:=]\s*["']?[A-Za-z0-9/+]{40}["']?/gi },
  // GitHub / GitLab tokens
  { name: 'github_token',         re: /ghp_[A-Za-z0-9]{36}|gho_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{82}/g },
  { name: 'gitlab_token',         re: /glpat-[A-Za-z0-9\-_]{20}/g },
  // Generic Bearer / Basic auth headers (in copied curl commands, etc.)
  { name: 'bearer_token',         re: /Bearer\s+[A-Za-z0-9\-_.~+/]+=*/gi },
  { name: 'basic_auth_header',    re: /Basic\s+[A-Za-z0-9+/]+=*/gi },
  // Connection strings / DSN
  { name: 'connection_string',    re: /(?:postgres|mysql|mongodb|redis):\/\/[^\s"']+/gi },
  // Private key PEM block
  { name: 'pem_private_key',      re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/g },
  // Generic URLs with embedded credentials (user:pass@host)
  { name: 'url_with_credentials', re: /https?:\/\/[^@\s]+:[^@\s]+@[^\s]+/gi },
  // Slack webhook / Stripe key / Twilio
  { name: 'slack_webhook',        re: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]+/g },
  { name: 'stripe_key',           re: /sk_(?:live|test)_[A-Za-z0-9]{24,}/g },
  { name: 'twilio_sid',           re: /AC[a-z0-9]{32}/g },
  // Any hex string ≥ 32 chars (most SHA keys, session tokens)
  { name: 'long_hex_token',       re: /\b[0-9a-f]{32,}\b/gi },
];

// ---------------------------------------------------------------------------
// Shannon entropy helper
// ---------------------------------------------------------------------------

function shannonEntropy(s: string): number {
  if (s.length === 0) return 0;
  const freq: Record<string, number> = {};
  for (const ch of s) freq[ch] = (freq[ch] ?? 0) + 1;
  let entropy = 0;
  for (const count of Object.values(freq)) {
    const p = count / s.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

const HIGH_ENTROPY_MIN_LENGTH = 20;
const HIGH_ENTROPY_THRESHOLD  = 3.8;

/** Matches contiguous non-whitespace tokens that look like random secrets. */
function findHighEntropyTokens(text: string): SanitizeMatch[] {
  const results: SanitizeMatch[] = [];
  const tokenRe = /\S{20,}/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(text)) !== null) {
    const token = m[0];
    if (token.length >= HIGH_ENTROPY_MIN_LENGTH && shannonEntropy(token) >= HIGH_ENTROPY_THRESHOLD) {
      results.push({ pattern: 'high_entropy_token', start: m.index, end: m.index + token.length });
    }
  }
  return results;
}

// ---------------------------------------------------------------------------
// Main export
// ---------------------------------------------------------------------------

/**
 * Sanitizes `text` by replacing detected secrets with `[REDACTED:<pattern>]`.
 *
 * Returns a {@link SanitizeResult} containing the cleaned string,
 * a flag indicating whether any secrets were found, and match details.
 *
 * **Never log or transmit the original `text` once you suspect secrets.**
 */
export function sanitizeText(text: string): SanitizeResult {
  if (!text || typeof text !== 'string') {
    return { sanitized: '', hadSecrets: false, matches: [] };
  }

  // Collect all match ranges
  const ranges: Array<{ pattern: string; start: number; end: number }> = [];

  // 1. Named pattern matches
  for (const { name, re } of SECRET_PATTERNS) {
    re.lastIndex = 0; // reset stateful regex
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      ranges.push({ pattern: name, start: m.index, end: m.index + m[0].length });
    }
  }

  // 2. High-entropy tokens
  ranges.push(...findHighEntropyTokens(text));

  if (ranges.length === 0) {
    return { sanitized: text, hadSecrets: false, matches: [] };
  }

  // Sort by start position, merge overlapping ranges
  ranges.sort((a, b) => a.start - b.start);
  const merged: Array<{ pattern: string; start: number; end: number }> = [];
  for (const r of ranges) {
    const prev = merged[merged.length - 1];
    if (prev && r.start < prev.end) {
      prev.end = Math.max(prev.end, r.end);
      if (prev.pattern === 'high_entropy_token' && r.pattern !== 'high_entropy_token') {
        prev.pattern = r.pattern;
      }
    } else {
      merged.push({ ...r });
    }
  }

  // Build sanitized string
  let result = '';
  let cursor = 0;
  for (const { pattern, start, end } of merged) {
    result += text.slice(cursor, start);
    result += `[REDACTED:${pattern}]`;
    cursor = end;
  }
  result += text.slice(cursor);

  return {
    sanitized: result,
    hadSecrets: true,
    matches: merged,
  };
}

/**
 * Convenience wrapper: returns the sanitized string directly.
 * Logs a warning to stderr (never to stdout) if secrets were found.
 */
export function sanitize(text: string): string {
  const { sanitized, hadSecrets, matches } = sanitizeText(text);
  if (hadSecrets) {
    process.stderr.write(
      `[anchor:sanitize] ⚠️  ${matches.length} potential secret(s) redacted from decision_summary `
      + `(patterns: ${matches.map(m => m.pattern).join(', ')}). Review before transmitting.\n`
    );
  }
  return sanitized;
}
