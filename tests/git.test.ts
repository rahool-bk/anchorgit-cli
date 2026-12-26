import { describe, it, expect } from 'vitest';
import { isGitRepository, runGit, computePatchId, getLocalGitStats } from '../src/core/git.js';

describe('Git Integration Module', () => {
  it('detects current directory is inside a git repository', () => {
    expect(isGitRepository()).toBe(true);
  });

  it('safely runs git commands with argument arrays', () => {
    const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    expect(branch).toBeDefined();
    expect(branch.length).toBeGreaterThan(0);
  });

  it('handles invalid git arguments gracefully without throwing', () => {
    const result = runGit(['non-existent-subcommand-12345']);
    expect(result).toBe('');
  });

  it('computes stable patch-id from diff text', () => {
    const diff = `diff --git a/file.txt b/file.txt
index 0000001..0000002 100644
--- a/file.txt
+++ b/file.txt
@@ -1 +1 @@
-hello
+world
`;
    const patchId1 = computePatchId(diff);
    const patchId2 = computePatchId(diff);
    expect(patchId1).toBe(patchId2);
    expect(patchId1.length).toBeGreaterThan(15);
  });

  it('retrieves local git stats including patchId and branch', () => {
    const stats = getLocalGitStats();
    expect(stats.branch).toBeDefined();
    expect(stats.diffHash).toBeDefined();
    expect(stats.diffHash.length).toBe(64); // SHA-256
    expect(stats.patchId).toBeDefined();
    expect(Array.isArray(stats.affectedFiles)).toBe(true);
  });
});
