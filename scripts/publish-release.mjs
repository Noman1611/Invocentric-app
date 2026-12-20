import fs from 'fs';
import path from 'path';
import https from 'https';
import dotenv from 'dotenv';

import { execSync } from 'child_process';

dotenv.config();

let TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
if (!TOKEN) {
  try {
    TOKEN = execSync('gh auth token', { encoding: 'utf8' }).trim();
  } catch (e) {
    console.warn('[Release] Could not retrieve token from gh CLI:', e.message);
  }
}
const OWNER = 'Noman1611';
const REPO = 'Invocentric-app';
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const TAG = `v${pkg.version}`;

const RELEASE_TITLE = `InvoCentric v${pkg.version} - Complete Security Hardening, Crash Fixes & Sync Reliability`;
const RELEASE_NOTES = `## InvoCentric v${pkg.version} Release Notes

### What's Fixed & Improved in v${pkg.version}:
- **Complete Security Hardening (WebApp, Backend API, Electron, Android & Firestore Rules):**
  - Hardened \`firestore.rules\`: owner/admin enforcement on \`/users\`, blocked non-admin privilege/billing field escalation, locked down \`/subscription_requests\`, \`/payments_subscription\`, \`/subscription_receipts\`, \`/email_logs\`, and hardened \`/app_auth_sessions\`, plus added rules for \`/quotations\`, \`/daily_book\`, \`/support_tickets\`, and \`/system_config\`.
  - Removed unverified base64 JWT fallback in \`checkAuth\`, removed hardcoded Admin PIN and \`invocentric_admin_override\` client backdoors, and locked down \`POST /api/users/sync-profile\` behind \`checkAuth\`.
  - Restricted \`POST /api/send-email\` to prevent open relay, enforced \`CRON_SECRET\` / \`x-vercel-cron\` on \`/api/cron/reminders\`, hardened OTP/password endpoints, added prototype pollution sanitization and HTML escaping, and blocked \`devOtp\` leaks in production.
  - Fixed OS command injection in Electron \`openInChrome\`, hardened local static server against path traversal, and removed wildcard CORS headers.
  - Enabled \`android:allowBackup="false"\`, \`cleartext: false\`, and environment-driven Android release signing configuration.
- **Critical Crash & Runtime Bug Fixes:**
  - Fixed React Rules-of-Hooks crash in \`MobileNav\` on \`/invoices/:id\` and \`/mobile-scan\`.
  - Fixed Electron \`localDbEngine\` double recycle-bin deletion and missing collections (\`daily_book\`, \`notifications\`, \`templates\`).
  - Fixed Capacitor \`backButton\` listener leak, global barcode scanner overwriting password/email inputs, and \`Payments\` checkbox toggle.
  - Replaced deprecated Gemini models with \`gemini-2.5-flash\`, \`gemini-2.5-flash-lite\`, and \`gemini-2.5-pro\`.
  - Added retry guard on \`vite:preloadError\` to prevent infinite reload loops.
- **Cloud Sync & Data Isolation Fixes:**
  - Removed cross-account localStorage fallback leaks and destructive profile wipes; stopped infinite Firestore read storm in \`useData.ts\`.
  - Added REST fallback JWT guard, in-flight deduplication, cooldown throttling, and proper offline deletion handling.
  - Fixed Admin approval/rejection to write directly to Firestore without polluting customer \`expenses\` or Admin \`localStorage\`.
  - Reduced Admin polling overhead and presence heartbeat frequency with visibility checks.
- **Cross-Platform Production Releases:**
  - **Desktop Software:** \`InvoCentric-Setup.exe\` & \`latest.yml\` (v${pkg.version})
  - **Android Mobile App:** \`InvoCentric.apk\` (v${pkg.version}, versionCode 59)
  - **Web Application:** Production build verified with TypeScript and automated test suite.
`;

const ASSETS = [
  {
    filePath: fs.existsSync('dist_electron/latest.yml') ? 'dist_electron/latest.yml' : 'latest.yml',
    name: 'latest.yml',
    contentType: 'text/yaml'
  },
  {
    filePath: 'InvoCentric.apk',
    name: 'InvoCentric.apk',
    contentType: 'application/vnd.android.package-archive'
  },
  {
    filePath: 'dist_electron/InvoCentric-Setup.exe',
    name: 'InvoCentric-Setup.exe',
    contentType: 'application/octet-stream'
  },
  {
    filePath: 'dist_electron/InvoCentric-Setup.exe.blockmap',
    name: 'InvoCentric-Setup.exe.blockmap',
    contentType: 'application/octet-stream'
  }
];

function uploadAssetHttps(uploadUrl, filePath, contentType) {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(uploadUrl);
    const stat = fs.statSync(filePath);

    const options = {
      hostname: urlObj.hostname,
      port: 443,
      path: urlObj.pathname + urlObj.search,
      method: 'POST',
      headers: {
        'Authorization': `token ${TOKEN}`,
        'User-Agent': 'InvoCentric-Release-Agent',
        'Content-Type': contentType,
        'Content-Length': stat.size
      },
      timeout: 30 * 60 * 1000 // 30 minutes timeout
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try {
            resolve(JSON.parse(data));
          } catch (_) {
            resolve({ ok: true });
          }
        } else {
          reject(new Error(`HTTP ${res.statusCode}: ${data}`));
        }
      });
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Upload socket timed out'));
    });

    const fileStream = fs.createReadStream(filePath);
    let uploadedBytes = 0;
    let lastLogTime = Date.now();

    fileStream.on('data', chunk => {
      uploadedBytes += chunk.length;
      if (Date.now() - lastLogTime > 3000) {
        lastLogTime = Date.now();
        const percent = ((uploadedBytes / stat.size) * 100).toFixed(1);
        process.stdout.write(`   Uploading... ${percent}% (${(uploadedBytes / 1024 / 1024).toFixed(1)} / ${(stat.size / 1024 / 1024).toFixed(1)} MB)\r`);
      }
    });

    fileStream.pipe(req);
  });
}

async function main() {
  console.log(`[Release] Starting GitHub release publication for ${TAG}...`);

  const headers = {
    'Authorization': `token ${TOKEN}`,
    'User-Agent': 'InvoCentric-Release-Agent',
    'Accept': 'application/vnd.github.v3+json'
  };

  // 1. Check if release already exists or create new
  let release = null;
  const existingRes = await fetch(`https://api.github.com/repos/${OWNER}/${REPO}/releases/tags/${TAG}`, { headers });
  if (existingRes.ok) {
    release = await existingRes.json();
    console.log(`[Release] Found existing release ${TAG} (ID: ${release.id})`);
  } else {
    console.log(`[Release] Creating new release ${TAG}...`);
    const createRes = await fetch(`https://api.github.com/repos/${OWNER}/${REPO}/releases`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tag_name: TAG,
        target_commitish: 'main',
        name: RELEASE_TITLE,
        body: RELEASE_NOTES,
        draft: false,
        prerelease: false
      })
    });

    if (!createRes.ok) {
      const errText = await createRes.text();
      throw new Error(`Failed to create release: HTTP ${createRes.status} - ${errText}`);
    }
    release = await createRes.json();
    console.log(`[Release] Created release ${TAG} (ID: ${release.id})`);
  }

  // 2. Upload assets (latest.yml and InvoCentric.apk first!)
  for (const asset of ASSETS) {
    const absPath = path.resolve(asset.filePath);
    if (!fs.existsSync(absPath)) {
      console.warn(`[Release] File not found: ${absPath}, skipping.`);
      continue;
    }

    const stat = fs.statSync(absPath);
    console.log(`\n[Release] Preparing asset: ${asset.name} (${(stat.size / 1024 / 1024).toFixed(2)} MB)...`);

    // Check if asset already exists in release
    const existingAsset = release.assets?.find(a => a.name === asset.name);
    if (existingAsset) {
      if (existingAsset.size === stat.size && asset.name !== 'InvoCentric.apk') {
        console.log(`✓ [Release] ${asset.name} is already fully uploaded (${(existingAsset.size / 1024 / 1024).toFixed(2)} MB), skipping.`);
        continue;
      }
      console.log(`[Release] Re-uploading asset ${asset.name} (fresh build), deleting old asset (ID: ${existingAsset.id})...`);
      await fetch(`https://api.github.com/repos/${OWNER}/${REPO}/releases/assets/${existingAsset.id}`, {
        method: 'DELETE',
        headers
      });
      console.log(`[Release] Deleted old asset.`);
    }

    const uploadUrl = `https://uploads.github.com/repos/${OWNER}/${REPO}/releases/${release.id}/assets?name=${encodeURIComponent(asset.name)}`;

    console.log(`[Release] Streaming ${asset.name} to GitHub...`);
    let attempts = 0;
    let uploaded = false;
    while (attempts < 3 && !uploaded) {
      attempts++;
      try {
        if (attempts > 1) {
          console.log(`[Release] Retrying ${asset.name} (Attempt ${attempts}/3)...`);
        }
        const uploadedData = await uploadAssetHttps(uploadUrl, absPath, asset.contentType);
        console.log(`\n✓ [Release] Successfully uploaded ${asset.name}! ${uploadedData?.browser_download_url || ''}`);
        uploaded = true;
      } catch (uploadErr) {
        console.error(`\n[Release] Error uploading ${asset.name} (Attempt ${attempts}/3):`, uploadErr.message);
        if (attempts < 3) {
          console.log(`[Release] Waiting 5 seconds before retry...`);
          await new Promise(r => setTimeout(r, 5000));
        }
      }
    }
  }

  // 3. Verify latest release endpoint
  console.log('\n[Release] Verifying latest release endpoint...');
  const latestRes = await fetch(`https://api.github.com/repos/${OWNER}/${REPO}/releases/latest`, { headers });
  if (latestRes.ok) {
    const latestData = await latestRes.json();
    console.log(`[Release] Confirmed! Latest release is now: ${latestData.tag_name} (${latestData.name})`);
    console.log('[Release] Available assets:');
    latestData.assets?.forEach(a => {
      console.log(`  - ${a.name} (${(a.size / 1024 / 1024).toFixed(2)} MB): ${a.browser_download_url}`);
    });
  }

  console.log(`\n🎉 Publication complete! Both Android and Windows app updaters will now discover ${TAG}.`);
}

main().catch(err => {
  console.error('[Release] Fatal Error:', err);
  process.exit(1);
});
