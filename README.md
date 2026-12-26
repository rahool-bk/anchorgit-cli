# ⚓ AnchorGit CLI

**A local-first, tamper-evident decision ledger for AI-assisted Git workflows.**

[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](https://opensource.org/licenses/Apache-2.0)
[![npm version](https://img.shields.io/npm/v/anchorgit-cli.svg)](https://www.npmjs.com/package/anchorgit-cli)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18.0.0-brightgreen.svg)](https://nodejs.org)

> **Status: early stage.** The CLI works fully offline. Cloud sync is optional and only runs after you pair with an AnchorGit account.

---

## Why AnchorGit?

AI writes code quickly. The reasons behind the changes often disappear.

Git records *what* changed. AnchorGit records *why* it changed: the trade-off, the architectural intent, the AI course correction. It stores that rationale next to a hash of your diff, in a local ledger you control, without transmitting your source code.

```
Local Git diff -> SHA-256 hash -> signed record -> local ledger (~/.anchor/ledger.json)
```

---

## Quickstart

### 1. Install

```bash
npm install -g anchorgit-cli
```

Or try it without installing:

```bash
npx -p anchorgit-cli anchor --help
```

### 2. Create your workstation identity

```bash
anchor pair
```

This creates a signing key for this workstation. The private key is stored in your OS keychain when one is available, otherwise in a file readable only by you (`0600`), and every record states which. Settings go to `~/.anchor/config.json`.

To connect an AnchorGit account for optional cloud sync, pass an API key:

```bash
anchor pair YOUR_API_KEY
```

### 3. Record a decision

Run it in a Git repository with changes in your working tree:

```bash
anchor decide "Moved session storage to Redis: the Postgres pool was saturating"
```

### 4. Use it

```bash
anchor log                 # your local decision history
anchor context src/auth    # decisions that touched a file or folder
anchor pr                  # Markdown decision brief for a pull request
anchor standup             # summary of recent decisions
```

---

## What to record

Use `anchor decide` for the decisions you will want to explain later.

- **Record:** architectural trade-offs, AI course corrections, security changes, breaking schema changes.
- **Skip:** typo fixes, formatting, routine dependency bumps.

---

## Command reference

| Command | Usage | Description |
| :--- | :--- | :--- |
| `pair` | `anchor pair [api-key]` | Creates the workstation identity. With an API key, also connects cloud sync. |
| `decide` | `anchor decide "<message>"` | Hashes your current diff, signs a record, and appends it to the local ledger. |
| `log` | `anchor log` | Shows the local ledger, including sync status per record. |
| `context` | `anchor context [path]` | Shows recent decisions for a file or folder. Works offline. |
| `pr` | `anchor pr` | Generates a Markdown decision brief for a pull request. |
| `standup` | `anchor standup` | Summarizes recent decisions for a standup. |
| `sync` | `anchor sync` / `anchor sync --status` | Sends pending records to the cloud (if paired) or shows sync status. |
| `whoami` | `anchor whoami` | Shows your workstation identity and pairing status. |

### `anchor decide` options

- `-c, --category <type>`: category of the decision (for example `architecture`, `ai-steering`, `security`; default `architecture`).
- `-d, --deliberation <seconds>`: how long you deliberated, in seconds (self-reported; default `0`).
- `--dry-run`: print the exact record that would be stored, without saving or sending anything.

### `anchor context` options

- `--limit <n>`: maximum decisions to show (default `10`).
- `--since <date>`: only decisions on or after this date.
- `--json`: machine-readable output.

### `anchor pair` options

- `--send-history`: when pairing with existing local records, send them in full.
- `--no-history`: keep existing local records private (only hash links are sent).

---

## What leaves your machine

AnchorGit is designed so your source code stays local. Everything works offline. Nothing is sent unless you pair with an API key.

**Never transmitted:** source code, diffs, ASTs, file contents, environment variables.

**Sent when cloud sync is enabled:**

- the decision text, after best-effort redaction of common secret patterns
- file paths of the changed files
- line counts (added and deleted)
- the SHA-256 hash of the diff and a patch identifier
- the commit and base commit SHA, and the branch name
- timestamps, a workstation identifier, and whether the key is in the keychain or a file
- hashes that link each record to the previous one, and the signature
- at pairing: the public key, hostname, operating system and architecture

File paths and decision text can themselves be sensitive. Redaction is best effort, so do not type credentials or private data into a decision.

**Control what is shared.** Records you choose not to share (and any local history you keep private when pairing) are sent only as hashes, never their content.

Inspect a record before anything is stored or sent:

```bash
anchor decide "Auditing the payload" --dry-run
```

```json
{
  "record_type": "decision",
  "id": "2b9f0c1e-0000-4000-8000-000000000000",
  "workstation_guid": "3fa9...c1",
  "timestamp": "2026-12-25T12:38:35.346Z",
  "decision_summary": "Auditing the payload",
  "category": "architecture",
  "commit_sha": "uncommitted",
  "base_commit_sha": "ad3f09da...",
  "patch_id": "e1ac1a53...",
  "branch": "main",
  "lines_added": 30,
  "lines_deleted": 24,
  "diff_sha256": "383f37fb...",
  "affected_files": ["src/index.ts"],
  "deliberation_seconds": 0,
  "deliberation_source": "cli_user_declared",
  "key_storage": "keychain",
  "parent_record_hash": "2d2368ab...",
  "ed25519_signature": "yUcpLzNP...",
  "record_hash": "83391cae..."
}
```

(Values shortened for readability.) When the commit lands, AnchorGit adds a separate signed record linking the decision to the commit; the original record is never edited.

---

## What the signature does and does not mean

Each record is signed with a key that stays on your workstation. Records are chained, so editing, deleting or reordering earlier records in the local ledger is detectable. When you sync, the service checks the signatures and records when it received each record.

This makes the ledger **tamper-evident**. It does **not**:

- prove who wrote the code, or whether AI was used
- prove that anyone reviewed the change
- act as third-party notarization or legal non-repudiation
- protect against someone who controls your account or workstation and signs new records

Fields such as deliberation time and its source are **self-reported**. The time inside a record comes from your machine; the time the service received it is the one to rely on.

AnchorGit is supporting evidence for your own engineering records. It is not a compliance certification and does not by itself satisfy any audit control.

---

## Configuration

| Variable | Effect |
| :--- | :--- |
| `ANCHOR_HOME` | Use a different directory instead of `~/.anchor` |
| `ANCHOR_NO_KEYCHAIN=1` | Store the key in a `0600` file instead of the OS keychain |
| `ANCHOR_NO_BACKGROUND_SYNC=1` | Never start a background sync (it is also off when `CI=true`) |
| `ANCHORGIT_API_URL` | Use a different API endpoint (`https` required, except `localhost`) |

Cloud sync runs as a short-lived background process after a command and never delays or fails the command. If the network is down, records stay in the local ledger and sync later.

---

## Known limitations

- Linux needs a Secret Service (libsecret) for keychain storage; otherwise a protected file is used and recorded as such.
- File permission protection is weaker on Windows.
- There is no key rotation or recovery yet. If you lose the key, a new workstation identity starts a new chain.
- Redaction of secrets in decision text is best effort.
- The local ledger is a plain JSON file. Anyone with access to your machine can read it.
- Tested mainly on Linux and macOS.

---

## Roadmap

- Evidence export for audit review
- Team views and search in the web studio
- Key rotation and recovery

Plans may change.

---

## Security

Report vulnerabilities privately by email rather than opening a public issue: **security@anchorgit.com** (replace with your real address before publishing).

## License and patent

Distributed under the Apache License 2.0.

Patent pending.
