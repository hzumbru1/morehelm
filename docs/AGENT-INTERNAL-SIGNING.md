# AI-Agent Playbook: Internal Code Signing & Self-Hosted Desktop Updates

> **Audience:** Any AI coding or operations agent and IT/DevOps engineers building and signing the Overseeker Tauri desktop app (`apps/desktop`) for **internal corporate or homelab distribution**—without buying an Apple Developer ID ($99/yr) or commercial Windows EV/OV certificate.

---

## Mandatory Agent Safety Rules (Read First)

1. **NEVER commit signing secrets or private keys to Git.** Keep `.p12`, `.pfx`, `.key`, `.pem`, `.gpg`, and `TAURI_SIGNING_PRIVATE_KEY` outside the repository (e.g., `~/.secrets/overseeker-signing/`, HSM, 1Password/Vault, or CI secret store).
2. **NEVER weaken OS security globally** (do not instruct users to disable Gatekeeper `spctl --master-disable` or Windows Defender). Always sign binaries with the organization's internal CA and distribute the **public** Root CA certificate via MDM / GPO / Intune.
3. **Require human approval before rotating the Tauri updater keypair.** Changing `plugins.updater.pubkey` in `apps/desktop/src-tauri/tauri.conf.json` breaks in-place auto-updates for existing desktop installs until users reinstall once.
4. **Always verify every signed artifact** before copying it into `OVERSEEKER_UPDATES_DIR` or publishing an internal release.

---

## Architecture Overview

There are **two independent signature layers** for internal Tauri desktop releases:

| Layer | Purpose | Cost | Who Trusts It |
| --- | --- | --- | --- |
| **1. Tauri Updater Signature (Ed25519)** | Proves auto-update bundles served at `/updates/*` came from your org | **Free** (built into Tauri) | Built into `tauri.conf.json` (`plugins.updater.pubkey`) |
| **2. OS Binary Signature (Internal PKI CA)** | Prevents OS warnings on company-managed macOS/Windows/Linux endpoints | **Free** (internal CA + MDM/GPO) | Company devices with your internal Root CA installed |

---

## Step 1 — Generate & Configure Free Tauri Updater Keys (All Platforms)

1. Generate an org-owned Ed25519 updater keypair **outside** the repo (run from the repository root):
   ```sh
   mkdir -p ~/.secrets/overseeker-signing && chmod 700 ~/.secrets/overseeker-signing
   cd apps/desktop
   npx @tauri-apps/cli signer generate -w ~/.secrets/overseeker-signing/tauri-updater.key
   ```
2. Copy the printed public key string (contents of `~/.secrets/overseeker-signing/tauri-updater.key.pub`) into `apps/desktop/src-tauri/tauri.conf.json`:
   ```json
   "plugins": {
     "updater": {
       "active": true,
       "endpoints": [
         "https://<your-overseeker-hub>/updates/latest.json"
       ],
       "pubkey": "<PASTE_BASE64_PUBLIC_KEY_HERE>",
       "requireSignedVersion": true
     }
   }
   ```
3. Before running any desktop build, export the private key in your shell (never commit it):
   ```sh
   export TAURI_SIGNING_PRIVATE_KEY="$(cat ~/.secrets/overseeker-signing/tauri-updater.key)"
   export TAURI_SIGNING_PRIVATE_KEY_PASSWORD="<key-password-or-empty>"
   ```

---

## Step 2 — Create an Internal Organization Root CA + Code-Signing Cert (If Your Org Doesn't Already Have One)

If your company already runs Active Directory Certificate Services (AD CS), Smallstep (`step-ca`), HashiCorp Vault PKI, or Jamf ADCS, **request a Code Signing certificate (`EKU: 1.3.6.1.5.5.7.3.3`) from your existing CA** instead of generating a new one.

Otherwise, create an offline internal Root CA + Code-Signing leaf cert in `~/.secrets/overseeker-signing/`:

```sh
cd ~/.secrets/overseeker-signing

# 1. Internal Root CA (10 years)
openssl genrsa -out org-root-ca.key 4096
openssl req -x509 -new -nodes -key org-root-ca.key -sha256 -days 3650 \
  -subj "/CN=Acme Corp Internal Root CA/O=Acme Corp" \
  -out org-root-ca.crt

# 2. Code-Signing Leaf Certificate (3 years, EKU = codeSigning)
cat > codesign.ext <<'EOF'
basicConstraints=CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=critical,codeSigning
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid,issuer
EOF

openssl genrsa -out org-codesign.key 4096
openssl req -new -key org-codesign.key \
  -subj "/CN=Acme Corp Internal Software Signing/O=Acme Corp" \
  -out org-codesign.csr
openssl x509 -req -in org-codesign.csr -CA org-root-ca.crt -CAkey org-root-ca.key \
  -CAcreateserial -out org-codesign.crt -days 1095 -sha256 -extfile codesign.ext

# 3. Export PKCS#12 bundle for macOS Keychain & Windows signtool/osslsigncode
openssl pkcs12 -export -out org-codesign.p12 \
  -inkey org-codesign.key -in org-codesign.crt -certfile org-root-ca.crt
chmod 600 org-root-ca.key org-codesign.key org-codesign.p12
```

> Only `org-root-ca.crt` (public cert) is ever distributed to employee devices. Keep all `.key` and `.p12` files strictly secret.

---

## Step 3 — Build & Sign Per Platform

### A. macOS (`.app` and `.dmg`)

1. Import the internal signing identity into a dedicated build keychain (on a macOS build host):
   ```sh
   security import ~/.secrets/overseeker-signing/org-codesign.p12 \
     -k ~/Library/Keychains/login.keychain-db -T /usr/bin/codesign
   security find-identity -v -p codesigning
   ```
2. Build the Tauri bundle from `apps/desktop` (Tauri automatically creates signed `.tar.gz.sig` updater artifacts when `TAURI_SIGNING_PRIVATE_KEY` is set):
   ```sh
   cd apps/desktop
   export APPLE_SIGNING_IDENTITY="Acme Corp Internal Software Signing"
   npx @tauri-apps/cli build --bundles app,dmg
   ```
3. Verify the signature explicitly:
   ```sh
   APP_PATH="src-tauri/target/release/bundle/macos/Overseeker.app"
   codesign --force --deep --options runtime --sign "$APPLE_SIGNING_IDENTITY" "$APP_PATH"
   codesign --verify --deep --strict --verbose=2 "$APP_PATH"
   ```
4. **Trust on company Macs via MDM (Jamf / Kandji / Mosyle / Intune):**
   - Upload `org-root-ca.crt` as a **Certificate payload** (`com.apple.security.root`) in a Configuration Profile (`.mobileconfig`) deployed to managed Macs.
   - Note: Internal certs do not pass Apple's online notarization service; when distributing internally via MDM (or direct HTTPS download), strip the quarantine flag if deployed by MDM script (`xattr -dr com.apple.quarantine /Applications/Overseeker.app`).

### B. Windows (`.msi` and NSIS `.exe`)

1. Build on Windows from `apps\desktop` (or via GitHub Actions `workflow_dispatch`):
   ```powershell
   cd apps\desktop
   npx @tauri-apps/cli build --bundles nsis,msi
   ```
2. Sign every installer and updater `.exe`/`.msi` with `signtool.exe` (Windows SDK) and an RFC 3161 timestamp server:
   ```powershell
   $pfx = "$env:USERPROFILE\.secrets\overseeker-signing\org-codesign.p12"
   $ts  = "http://timestamp.digicert.com"
   Get-ChildItem src-tauri\target\release\bundle -Recurse -Include *.exe,*.msi | ForEach-Object {
     signtool sign /fd SHA256 /f $pfx /p $env:PFX_PASSWORD /tr $ts /td SHA256 $_.FullName
     signtool verify /pa /v $_.FullName
   }
   ```
   *(Cross-signing from Linux/macOS is also supported with `osslsigncode sign -pkcs12 org-codesign.p12 -h sha256 -t http://timestamp.digicert.com -in in.exe -out out.exe`.)*
3. **Trust on company Windows PCs:**
   - **Active Directory GPO:** *Computer Configuration → Policies → Windows Settings → Security Settings → Public Key Policies → Trusted Root Certification Authorities* → Import `org-root-ca.crt`.
   - **Microsoft Intune:** *Devices → Configuration → Create → Templates → Trusted certificate* → Upload `org-root-ca.crt` to *Computer certificate store - Root*.

### C. Linux (`.deb` and AppImage)

1. Build on Linux from `apps/desktop`:
   ```sh
   cd apps/desktop
   npx @tauri-apps/cli build --bundles deb,appimage
   ```
2. Sign checksums (and `.deb` via `dpkg-sig` or APT repo `Release.gpg`) using your org's internal GPG release key:
   ```sh
   cd src-tauri/target/release/bundle
   sha256sum deb/*.deb appimage/*.AppImage > SHA256SUMS
   gpg --batch --yes --armor --detach-sign --output SHA256SUMS.asc SHA256SUMS
   gpg --verify SHA256SUMS.asc SHA256SUMS
   ```

---

## Step 4 — Publish Signed Auto-Updates to Your Overseeker Hub

Overseeker natively serves desktop updates at `GET /updates/*` whenever `OVERSEEKER_UPDATES_DIR` is configured on the hub.

1. Generate the update feed from the repository root with `scripts/make-update-feed.mjs` (refuses to publish unsigned artifacts) and place the generated `latest.json`, archives (`.tar.gz`, `.nsis.zip` / `-setup.exe`, `.AppImage`), and `.sig` files into the hub's updates directory (mounted read-only in Docker as `/var/lib/overseeker/updates` or `/updates`):
   ```sh
   node scripts/make-update-feed.mjs --base-url https://<your-overseeker-hub>/updates
   ```
2. `latest.json` format (Tauri v2):
   ```json
   {
     "version": "0.2.0",
     "notes": "Internal signed release",
     "pub_date": "2026-01-15T18:00:00Z",
     "platforms": {
       "darwin-aarch64": {
         "signature": "<CONTENTS_OF_Overseeker.app.tar.gz.sig>",
         "url": "https://<your-overseeker-hub>/updates/Overseeker_0.2.0_aarch64.app.tar.gz"
       },
       "windows-x86_64": {
         "signature": "<CONTENTS_OF_Overseeker_0.2.0_x64-setup.nsis.zip.sig>",
         "url": "https://<your-overseeker-hub>/updates/Overseeker_0.2.0_x64-setup.nsis.zip"
       },
       "linux-x86_64": {
         "signature": "<CONTENTS_OF_Overseeker_0.2.0_amd64.AppImage.tar.gz.sig>",
         "url": "https://<your-overseeker-hub>/updates/Overseeker_0.2.0_amd64.AppImage.tar.gz"
       }
     }
   }
   ```
3. Run the deployment doctor from the repository root to verify the feed is live and valid:
   ```sh
   npm run doctor -- --url https://<your-overseeker-hub>
   ```

---

## Agent Completion Checklist

Before reporting success to the user, verify:
- [ ] `git status` shows **zero** private keys, `.p12`, `.pfx`, `.csr`, or `.srl` files tracked or untracked inside the repository.
- [ ] Every signed binary passes native verification (`codesign --verify --strict`, `signtool verify /pa`, or `gpg --verify`).
- [ ] `latest.json` parses as valid JSON, matches `apps/desktop/src-tauri/tauri.conf.json` version, and every referenced URL returns HTTP `200`.
- [ ] Public `org-root-ca.crt` path and MDM/GPO deployment steps are summarized for the IT administrator.
