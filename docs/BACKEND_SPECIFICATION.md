# AnchorGit Backend Cryptographic Specification & Verification Standard
**Version:** 1.0.0  
**Standard:** RFC 8785 (JSON Canonicalization Scheme - JCS) & RFC 8032 (Ed25519)  
**Target:** AnchorGit Cloud Audit Vault & API Engineers

---

## 1. Executive Architecture Summary

AnchorGit records developer intent and architectural trade-offs without ingesting proprietary source code. The CLI notarizes diffs locally, signs canonical JSON representations using an asymmetric **Ed25519** workstation keypair, and structures entries into an append-only, tamper-evident hash chain.

To prevent local ledger destruction, fork attacks, or arbitrary history rewrites, the AnchorGit Cloud backend serves as the **authoritative anchor**:
1. The backend stores the registered Ed25519 public key per workstation.
2. The backend enforces an **anti-fork rule** by tracking the latest `chain_head` hash and rejecting any payload whose `parent_record_hash` diverges from the stored head.
3. The backend independently verifies all signatures over RFC 8785 canonical JSON bytes.
4. The backend records assurance levels (`keychain` vs. `file`) to distinguish hardware-protected keys from file fallbacks.
5. The backend models pending-to-landed commit links as immutable forward events (`commit_link` records) without mutating historical decisions.

---

## 2. Workstation Registration Protocol (`/api/v1/pair`)

### 2.1 Endpoint: `POST /api/v1/pair`
**Headers:**
- `Authorization: Bearer <api-key>`
- `Content-Type: application/json`

**Request Body:**
```json
{
  "public_key_hex": "302a300506032b6570032100e4b...64-char-hex",
  "key_algorithm": "ed25519",
  "key_storage": "keychain", // or "file"
  "hostname": "mbp-m3-pro",
  "platform": "darwin",
  "arch": "arm64"
}
```

### 2.2 Backend Verification & Storage Rules
1. Validate `public_key_hex` is a valid Ed25519 SubjectPublicKeyInfo (SPKI) DER hex string (44 bytes total, containing the 32-byte raw public key).
2. Store `public_key_hex`, `key_storage`, `workstation_status: "active"`, and initialize `latest_chain_head: "GENESIS"`.
3. If `key_storage === "file"`, flag the workstation record in the audit database with `assurance_level: "weaker_file_storage"`.

---

## 3. RFC 8785 JSON Canonicalization Scheme (JCS) Standard

Every record signed by the CLI and verified by the backend uses strict RFC 8785 canonicalization.

### 3.1 Serialization Rules
1. **Key Ordering:** Object keys MUST be sorted in ascending order by UTF-16 code units (equivalent to standard lexicographical sort).
2. **Whitespace:** Whitespace characters (`\r`, `\n`, `\t`, space) between tokens MUST NOT be emitted.
3. **Numbers:** Numbers MUST be serialized according to ECMAScript standard specifications without leading zeros or unnecessary trailing zeros.
4. **Undefined Values:** Object properties whose values are `undefined` MUST be excluded.
5. **Character Encoding:** Output MUST be UTF-8 encoded.

---

## 4. Payload Schemas & Signature Coverage

### 4.1 Decision Record (`record_type: "decision"`)

#### Canonical Signable Payload:
```json
{
  "affected_files": ["src/api/client.ts", "src/core/crypto.ts"],
  "base_commit_sha": "7f97135c5cc93b9016ebd408a621519b4a312fb8",
  "branch": "main",
  "category": "architecture",
  "commit_sha": "uncommitted",
  "decision_summary": "Switched session storage to Redis for multi-region scale",
  "deliberation_seconds": 120,
  "deliberation_source": "cli_user_declared",
  "diff_sha256": "549fae68113419ce832a74f32780aac950cc515e23b3943e240765794a6c45a5",
  "id": "64c67a7c-bb07-4942-b071-776155c8d555",
  "key_storage": "keychain",
  "lines_added": 42,
  "lines_deleted": 12,
  "parent_record_hash": "GENESIS",
  "patch_id": "2fd781112b11df4825cc8915ac260ec0c122e799",
  "record_type": "decision",
  "timestamp": "2026-11-21T01:00:00.000Z",
  "workstation_guid": "261ef98cc3c99915d4ff6828729dfa64"
}
```

#### Transmitted Full Decision Payload:
```json
{
  "decision": {
    "record_type": "decision",
    "id": "64c67a7c-bb07-4942-b071-776155c8d555",
    "workstation_guid": "261ef98cc3c99915d4ff6828729dfa64",
    "timestamp": "2026-11-21T01:00:00.000Z",
    "decision_summary": "Switched session storage to Redis for multi-region scale",
    "category": "architecture",
    "commit_sha": "uncommitted",
    "base_commit_sha": "7f97135c5cc93b9016ebd408a621519b4a312fb8",
    "patch_id": "2fd781112b11df4825cc8915ac260ec0c122e799",
    "branch": "main",
    "lines_added": 42,
    "lines_deleted": 12,
    "diff_sha256": "549fae68113419ce832a74f32780aac950cc515e23b3943e240765794a6c45a5",
    "affected_files": ["src/api/client.ts", "src/core/crypto.ts"],
    "deliberation_seconds": 120,
    "deliberation_source": "cli_user_declared",
    "key_storage": "keychain",
    "parent_record_hash": "GENESIS",
    "record_hash": "dc042c066b7a...",
    "ed25519_signature": "p0QjzOEZJmG8iFtsJIne7h143STZjg1tDZyMhG1nsgZ2F7A5LPXwJU5_7fiJn5wKEz5Qf7W_Hetp649Rjn6gAw"
  }
}
```

---

### 4.2 Append-Only Commit Link Record (`record_type: "commit_link"`)

When uncommitted changes land in a git commit, AnchorGit NEVER mutates the historical decision. Instead, it creates an immutable forward link event.

#### Canonical Signable Payload:
```json
{
  "base_commit_sha": "7f97135c5cc93b9016ebd408a621519b4a312fb8",
  "commit_sha": "116b5759ffec28749d2be0a10946f97db8852cee",
  "id": "e4a77b81-64d8-4be6-a45e-8517c469f691",
  "key_storage": "keychain",
  "parent_record_hash": "dc042c066b7a...",
  "record_type": "commit_link",
  "target_decision_id": "64c67a7c-bb07-4942-b071-776155c8d555",
  "target_patch_id": "2fd781112b11df4825cc8915ac260ec0c122e799",
  "timestamp": "2026-11-21T01:30:00.000Z",
  "workstation_guid": "261ef98cc3c99915d4ff6828729dfa64"
}
```

---

## 5. Backend Ingestion & Chain Head Verification Algorithm

When receiving `POST /api/v1/decide`:

```ruby
# Example Rails Verification Controller / Service
class Api::V1::DecisionsController < ApplicationController
  before_action :authenticate_workstation!

  def create
    record = params.require(:decision).permit!
    workstation = current_workstation

    # 1. Anti-Fork & Chain Head Integrity Check
    expected_parent = workstation.latest_chain_head || "GENESIS"
    if record[:parent_record_hash] != expected_parent
      render json: {
        error: "Chain divergence or rollback detected.",
        expected_parent_hash: expected_parent,
        received_parent_hash: record[:parent_record_hash]
      }, status: :conflict # HTTP 409
      return
    end

    # 2. Extract Canonical Fields (exclude record_hash and ed25519_signature)
    canonical_dict = record.to_h.except("record_hash", "ed25519_signature", "hmac_signature")
    canonical_json = RFC8785.canonicalize(canonical_dict)

    # 3. Verify Record Checksum
    computed_hash = Digest::SHA256.hexdigest(canonical_json)
    if record[:record_hash] != computed_hash
      render json: { error: "Tampered record hash." }, status: :unprocessable_entity
      return
    end

    # 4. Verify Ed25519 Workstation Signature
    public_key = Ed25519::VerifyKey.new([workstation.public_key_hex].pack("H*")[12..43])
    raw_signature = Base64.urlsafe_decode64(record[:ed25519_signature])

    begin
      public_key.verify(raw_signature, canonical_json)
    rescue Ed25519::VerifyError
      render json: { error: "Cryptographic signature verification failed." }, status: :unauthorized
      return
    end

    # 5. Persist Record & Advance Chain Head Atomically
    Workstation.transaction do
      db_record = workstation.records.create!(record.to_h)
      workstation.update!(latest_chain_head: record[:record_hash])
    end

    render json: { status: "notarized", chain_head: record[:record_hash] }, status: :created
  end
end
```

---

## 6. Key Storage Assurance Levels

The Audit Vault UI must reflect the cryptographic assurance level of each notarized decision:

| `key_storage` Value | Workstation Environment | Audit Vault Badge | Assurance Level |
| :--- | :--- | :--- | :--- |
| `keychain` | macOS Keychain, Windows Credential Manager, Linux SecretService | 🛡️ Hardware / OS Keychain Protected | **High Assurance** |
| `file` | Linux headless/CI, Docker container, fallback file storage (`0600`) | ⚠️ Local File Storage (Non-Hardware) | **Weaker Assurance** |

---

## 7. Key Rotation & Revocation Protocol (Future Roadmap)

### 7.1 Key Rotation (`POST /api/v1/workstations/rotate_key`)
1. Workstation generates a new Ed25519 keypair: $K_{new}$.
2. Workstation constructs a canonical `key_rotation` payload:
   ```json
   {
     "action": "rotate_key",
     "new_public_key_hex": "<spki_hex>",
     "timestamp": "<iso_timestamp>",
     "parent_record_hash": "<current_chain_head>"
   }
   ```
3. Workstation signs the rotation payload using the **current active private key** ($K_{old}$).
4. Backend verifies the signature against $K_{old}$, appends the rotation record to the audit chain, registers $K_{new}$ as active, and retires $K_{old}$.

### 7.2 Key Revocation (`POST /api/v1/workstations/revoke`)
1. User or administrator marks workstation lost, stolen, or decommissioned from the Web Dashboard.
2. Backend sets `workstation.status = "revoked"` and `workstation.revoked_at = Time.now`.
3. Evidentiary rules:
   * Decisions notarized **before** `revoked_at` remain cryptographically valid historical evidence.
   * Any future payload submitted using the revoked key is permanently rejected.
