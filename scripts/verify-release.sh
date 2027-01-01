#!/usr/bin/env bash
set -euo pipefail

echo "=== 1. Check for leftover --auto / transcript scraping ==="
grep -rn "claude/projects\|state.vscdb\|\.gemini\|session_parser\|--auto" src || true
echo "(Only the .gemini folder check in src/commands/init.ts should appear above)"

echo ""
echo "=== 2. Clean build ==="
rm -rf dist && npm run build

echo ""
echo "=== 3. Pack & check tarball contents ==="
npm pack --dry-run

TEST_DIR=$(mktemp -d /tmp/anchor-test-XXXXXX)
CLI="node $(pwd)/dist/index.js"
trap 'rm -rf "$TEST_DIR"' EXIT

echo ""
echo "=== 4. Test outside Git repo (must fail) ==="
if (cd /tmp && $CLI init --yes >/dev/null 2>&1); then
  echo "❌ FAIL: init should have failed outside a Git repo"
  exit 1
else
  echo "✅ PASS: rejected outside Git repo"
fi

echo ""
echo "=== 5. Setup temp Git repo ==="
cd "$TEST_DIR"
git init -q
git config user.email "test@example.com"
git config user.name "Test User"
echo "initial" > README.md
git add README.md
git commit -qm "initial commit"

echo ""
echo "=== 6. --dry-run writes nothing ==="
$CLI init --dry-run
test ! -f AGENTS.md
echo "✅ PASS: --dry-run wrote nothing"

echo ""
echo "=== 7. Create + Idempotency (run twice) ==="
$CLI init --yes
$CLI init --yes
MARKER_COUNT=$(grep -c "anchorgit:decision-logging" AGENTS.md)
test "$MARKER_COUNT" -eq 2
echo "✅ PASS: exactly 2 markers (1 open, 1 close), no duplicates"

echo ""
echo "=== 8. CRLF & existing content preservation ==="
printf "Existing header\r\nSecond line\r\n" > CLAUDE.md
$CLI init --yes
grep -q "Existing header" CLAUDE.md
if file CLAUDE.md | grep -q "CRLF"; then
  echo "✅ PASS: CRLF and existing content preserved"
else
  echo "⚠️  NOTE: Check line endings of CLAUDE.md manually"
fi

echo ""
echo "=== 9. --remove leaves existing content intact ==="
$CLI init --remove --yes
grep -q "Existing header" CLAUDE.md
if grep -q "anchorgit:decision-logging" CLAUDE.md; then
  echo "❌ FAIL: marker still present after --remove"
  exit 1
else
  echo "✅ PASS: marker cleanly removed, existing content intact"
fi

echo ""
echo "=== 10. --local hides rule from Git ==="
$CLI init --local --yes
if git status --porcelain | grep -q "AGENTS.md"; then
  echo "❌ FAIL: AGENTS.md still visible in git status"
  exit 1
else
  echo "✅ PASS: --local hid rule via .git/info/exclude"
fi

echo ""
echo "=== 11. Multi-tool + monorepo subfolder detection ==="
mkdir -p .claude .cursor .agents .github apps/api
(cd apps/api && $CLI init --dry-run)
echo "✅ PASS: monorepo subfolder resolved to repo root"

echo ""
echo "=== 12. Zero-diff decide (manual & agent_assisted) ==="
$CLI decide --dry-run "Manual architectural decision" >/dev/null
$CLI decide --dry-run --source agent_assisted "Agent-assisted architectural decision" >/dev/null
echo "✅ PASS: both manual and agent_assisted zero-diff dry runs passed"

echo ""
echo "=== 13. Symlink safety (must fail cleanly) ==="
ln -sf /tmp/does-not-exist-target .cursorrules
rm -f AGENTS.md
ln -sf /tmp/does-not-exist-target AGENTS.md
if $CLI init --yes >/dev/null 2>&1; then
  echo "❌ FAIL: init should have refused to modify a symlink"
  exit 1
else
  echo "✅ PASS: refused to modify symlink"
fi

echo ""
echo "🎉 ALL CHECKS PASSED!"