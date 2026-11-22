import os from 'node:os';
import { saveConfig, getConfig, KeyStorageType } from '../core/config.js';
import { generateWorkstationKeypair } from '../core/crypto.js';

export async function handlePair(token?: string): Promise<void> {
  try {
    const config = getConfig();
    const apiUrl = config.apiUrl || process.env.ANCHORGIT_API_URL || 'https://api.anchorgit.com';

    // Generate (or reuse) an Ed25519 workstation keypair.
    // The private key is stored in the OS keychain; the public key is registered.
    console.log('\n⚓ Generating Ed25519 workstation keypair...');
    let publicKeyHex: string;
    let keychainStored: boolean;
    let fallbackPrivateKeyHex: string | undefined;

    try {
      ({ publicKeyHex, keychainStored, fallbackPrivateKeyHex } = await generateWorkstationKeypair());
    } catch (err: any) {
      console.error(`❌ Failed to generate keypair: ${err.message}`);
      process.exit(1);
    }

    const keyStorage: KeyStorageType = keychainStored ? 'keychain' : 'file';

    if (!keychainStored) {
      console.log('\n' + '─'.repeat(70));
      console.warn('⚠️  CRITICAL SECURITY NOTICE: OS Keychain service unavailable.');
      console.warn('   The private key was stored in ~/.anchor/config.json (chmod 0600).');
      console.warn('   Records signed with this key will carry `key_storage: "file"`.');
      console.warn('   The AnchorGit Audit Vault displays this with weaker assurance');
      console.warn('   compared to hardware-protected OS keychain keys.');
      console.log('─'.repeat(70) + '\n');
    }

    const cleanToken = token?.trim();

    // IF NO TOKEN: Run pure Local Pairing Mode
    if (!cleanToken) {
      const localUser = os.userInfo().username || 'local-developer';

      saveConfig({
        username: localUser,
        publicKeyHex,
        keyStorage,
        ...(fallbackPrivateKeyHex ? { privateKeyHex: fallbackPrivateKeyHex } : {}),
        pairedAt: new Date().toISOString(),
      });

      console.log(`\n⚓ Operating in Local Workstation Mode (Web Studio Offline)`);
      console.log(`   ├─ Public Key:  ${publicKeyHex.substring(0, 24)}...`);
      console.log(`   ├─ Key Storage: ${keychainStored ? '✅ OS Keychain (Hardware/System Protected)' : '⚠️  File Fallback (~/.anchor/config.json 0600)'}`);
      console.log(`   └─ Local User:  @${localUser}`);
      console.log(`\n✅ Workstation Initialized Locally!`);
      console.log(`   Credentials saved to ~/.anchor/config.json (permissions 0600)`);
      console.log(`   You can now run \`anchor decide "your message"\` to notarize decisions locally.\n`);

      process.exit(0);
    }

    // IF TOKEN PROVIDED: Register public key with cloud
    console.log(`\n⚓ Pairing Workstation with AnchorGit Cloud...`);
    console.log(`   ├─ Public Key:  ${publicKeyHex.substring(0, 24)}...`);
    console.log(`   ├─ Key Storage: ${keyStorage}`);
    console.log(`   └─ Endpoint:    ${apiUrl}`);

    try {
      const response = await fetch(`${apiUrl}/api/v1/pair`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${cleanToken}`,
        },
        body: JSON.stringify({
          public_key_hex: publicKeyHex,
          key_algorithm: 'ed25519',
          key_storage: keyStorage,
          hostname: os.hostname(),
          platform: os.platform(),
          arch: os.arch(),
        }),
      });

      if (!response.ok) {
        throw new Error(`Server returned HTTP ${response.status}`);
      }

      const data = (await response.json()) as { username?: string };
      const username = data.username || 'developer';

      saveConfig({
        apiKey: cleanToken,
        username: username,
        publicKeyHex,
        keyStorage,
        ...(fallbackPrivateKeyHex ? { privateKeyHex: fallbackPrivateKeyHex } : {}),
        apiUrl: apiUrl,
        pairedAt: new Date().toISOString(),
      });

      console.log(`\n✅ Workstation Paired Successfully!`);
      console.log(`   Welcome, @${username}! Public key registered. Credentials saved to ~/.anchor/config.json`);
      console.log(`   🌐 View your profile: https://anchorgit.com/p/${username}\n`);

      process.exit(0);
    } catch (networkErr: any) {
      console.warn(`\n⚠️  Could not reach AnchorGit Cloud (${networkErr.message}).`);
      console.log(`   Falling back to Local Workstation Pairing...`);

      const localUser = os.userInfo().username || 'developer';
      saveConfig({
        apiKey: cleanToken,
        username: localUser,
        publicKeyHex,
        keyStorage,
        ...(fallbackPrivateKeyHex ? { privateKeyHex: fallbackPrivateKeyHex } : {}),
        pairedAt: new Date().toISOString(),
      });

      console.log(`\n✅ Workstation Paired Locally (Pending Cloud Sync)`);
      console.log(`   Saved to ~/.anchor/config.json. Run \`anchor decide\` to proceed offline.\n`);

      process.exit(0);
    }
  } catch (err: any) {
    console.error(`❌ Pairing failed: ${err.message}`);
    process.exit(1);
  }
}
