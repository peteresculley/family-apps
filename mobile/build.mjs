// Builds the Android apps into mobile/dist/<app>.apk. Only apps that need something a browser can't do get one
// (see CLAUDE.md): Sleep (cameras, crying alerts, widget), Family (sharing the phone's location) and Today (widget).
// The rest are PWAs.
//
// Each app is a thin Capacitor shell around the live web app on the server, so a normal server deploy updates
// what the apps show. A new APK is only needed when the Android side changes (this folder).
//
//   npm run build            build, signed with mobile/release.jks (made on the first run; back it up)
//   npm run upload           put dist/*.apk and their versions in the family's R2 bucket (needs Wrangler logged in);
//                            the apps on the phones then update themselves (Updater.java). Only some: npm run upload -- today
//
// Settings come from the environment or mobile/.env:
//   SERVER_URL=https://chat.example.com     required: where the apps load from
//   ANDROID_HOME=~/Android/Sdk               default
//
// mobile/google-services.json (from the Firebase console, not in git) gives the Family app its pushes: someone
// opening the map asks the other phone for a fresh location. Without it the Family app works, just without that.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

const here = path.dirname(new URL(import.meta.url).pathname);
const repo = path.dirname(here);
const androidDir = path.join(here, 'android');
const distDir = path.join(here, 'dist');

const APPS = [
  { flavor: 'sleep', name: 'Sleep', prefix: '/s/', web: 'sleep' },
  { flavor: 'family', name: 'Family', prefix: '/f/', web: 'family', firebase: true },
  { flavor: 'today', name: 'Today', prefix: '/d/', web: 'today' },
];

if (fs.existsSync(path.join(here, '.env'))) process.loadEnvFile(path.join(here, '.env'));
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', ...opts });

if (process.argv.includes('--upload')) upload();
else await build();

async function build() {
  const serverUrl = (process.env.SERVER_URL ?? '').replace(/\/+$/, '');
  if (!/^https?:\/\/[^/]+$/.test(serverUrl)) {
    fail('Set SERVER_URL (in mobile/.env or the environment) to the server, e.g. SERVER_URL=https://chat.example.com');
  }
  process.env.ANDROID_HOME ??= path.join(os.homedir(), 'Android', 'Sdk');
  if (!fs.existsSync(process.env.ANDROID_HOME)) fail(`No Android SDK at ${process.env.ANDROID_HOME}; set ANDROID_HOME.`);

  for (const app of APPS) await writeFlavor(app, serverUrl);
  ensureKeystore();

  // Generates the Gradle files for Capacitor itself (capacitor-cordova-android-plugins/ etc.).
  run('npx', ['cap', 'sync', 'android'], { cwd: here });

  const now = new Date();
  const versionCode = Math.floor((now.getTime() - Date.UTC(2026, 0, 1)) / 60_000); // minutes: always increases
  let commit = 'local';
  try {
    commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repo }).toString().trim();
  } catch {}
  const versionName = `${now.toISOString().slice(0, 10)}-${commit}`;
  const gradleArgs = [`-PversionCode=${versionCode}`, `-PversionName=${versionName}`, `-Pcleartext=${serverUrl.startsWith('http:')}`];
  run('./gradlew', ['assembleRelease', ...gradleArgs, '--quiet'], {
    cwd: androidDir,
  });

  fs.mkdirSync(distDir, { recursive: true });
  for (const { flavor } of APPS) {
    const apk = path.join(androidDir, 'app/build/outputs/apk', flavor, 'release', `app-${flavor}-release.apk`);
    fs.copyFileSync(apk, path.join(distDir, `${flavor}.apk`));
    fs.writeFileSync(path.join(distDir, `${flavor}.json`), JSON.stringify({ version: versionCode, name: versionName }) + '\n');
  }
  console.log(`\nBuilt ${versionName} (${versionCode}) for ${serverUrl}:`);
  for (const { flavor } of APPS) console.log(`  mobile/dist/${flavor}.apk`);
  console.log('Put them in the bucket (npm run upload): the installed apps then update themselves at 7:00 the next morning.');
}

/** android/app/src/<flavor>/: where the app loads from, its icon and its colour. */
async function writeFlavor({ flavor, name, prefix, web, firebase }, serverUrl) {
  const dir = path.join(androidDir, 'app/src', flavor);
  fs.rmSync(dir, { recursive: true, force: true });
  const write = (rel, data) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), data);
  };

  const config = {
    appId: `family.apps.${flavor}`,
    appName: name,
    webDir: 'www',
    appendUserAgent: `FamilyApp/${flavor}`,
    server: {
      url: serverUrl + prefix,
      cleartext: serverUrl.startsWith('http:'),
      // Signing in (Cloudflare Access) happens on the team's own address; other sites open in the browser.
      allowNavigation: ['*.cloudflareaccess.com'],
    },
  };
  write('assets/capacitor.config.json', JSON.stringify(config, null, 2) + '\n');

  // The web app's maskable icon is full-bleed on one colour; its corner pixel is that colour.
  const icon = path.join(repo, 'web', web, 'public', 'icon-maskable-512.png');
  write('res/drawable-nodpi/app_icon.png', fs.readFileSync(icon));
  const { data } = await sharp(icon).extract({ left: 0, top: 0, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true });
  const color = '#' + [...data.subarray(0, 3)].map((b) => b.toString(16).padStart(2, '0')).join('');
  write('res/values/app.xml', `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="app_color">${color}</color>\n</resources>\n`);
  if (firebase) {
    const values = firebaseValues(`family.apps.${flavor}`);
    if (values) {
      const strings = Object.entries(values).map(([k, v]) => `    <string name="${k}" translatable="false">${v}</string>`);
      write('res/values/firebase.xml', `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n${strings.join('\n')}\n</resources>\n`);
    }
  }
}

/**
 * The strings Firebase starts from (what Google's Gradle plugin would make from google-services.json), for one app.
 * Without the file, or without that app in it: null, and the app has no pushes.
 */
function firebaseValues(packageName) {
  const file = path.join(here, 'google-services.json');
  if (!fs.existsSync(file)) {
    console.warn(`No mobile/google-services.json: ${packageName} is built without pushes (no fresh location on opening the map).`);
    return null;
  }
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  const client = json.client?.find((c) => c.client_info?.android_client_info?.package_name === packageName);
  if (!client) fail(`mobile/google-services.json has no Android app ${packageName}: add it in the Firebase console and download the file again.`);
  const escape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/'/g, "\\'");
  return Object.fromEntries(
    Object.entries({
      google_app_id: client.client_info.mobilesdk_app_id,
      google_api_key: client.api_key?.[0]?.current_key,
      gcm_defaultSenderId: json.project_info.project_number,
      project_id: json.project_info.project_id,
      google_storage_bucket: json.project_info.storage_bucket,
    })
      .filter(([, v]) => v)
      .map(([k, v]) => [k, escape(v)]),
  );
}

/** The key every release is signed with. Android only installs an update signed with the same key. */
function ensureKeystore() {
  const props = path.join(here, 'keystore.properties');
  if (fs.existsSync(props)) return;
  const password = crypto.randomBytes(24).toString('base64url');
  run('keytool', [
    '-genkeypair', '-keystore', path.join(here, 'release.jks'), '-alias', 'family', '-keyalg', 'RSA', '-keysize', '4096',
    '-validity', '36500', '-storepass', password, '-keypass', password, '-dname', 'CN=Family apps',
  ]);
  fs.writeFileSync(props, `storeFile=release.jks\nstorePassword=${password}\nkeyAlias=family\nkeyPassword=${password}\n`, { mode: 0o600 });
  console.log('\n*** Created the signing key mobile/release.jks + mobile/keystore.properties. Back both up somewhere safe:');
  console.log('*** without them, installed apps can only be replaced by uninstalling them (and signing in again).\n');
}

function upload() {
  const only = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const unknown = only.find((a) => !APPS.some(({ flavor }) => flavor === a));
  if (unknown) fail(`No app called ${unknown}.`);
  const apks = APPS.map(({ flavor }) => flavor).filter((f) => !only.length || only.includes(f)).filter((f) => fs.existsSync(path.join(distDir, `${f}.apk`)));
  if (!apks.length) fail('Nothing in mobile/dist/; run npm run build first.');
  const put = (file) => run('npx', ['wrangler', 'r2', 'object', 'put', `family-apps/apks/${file}`, '--file', path.join(distDir, file), '--remote'], { cwd: repo });
  for (const f of apks) {
    if (!fs.existsSync(path.join(distDir, `${f}.json`))) fail(`No mobile/dist/${f}.json with its version; run npm run build again.`);
    // The version last: phones download the APK once they see a newer one.
    put(`${f}.apk`);
    put(`${f}.json`);
  }
}

function fail(msg) {
  console.error(msg);
  process.exit(1);
}
