#!/usr/bin/env node
// Zero-dependency macOS .app bundle assembler & ad-hoc signer for Yunna (Tauri v2 shell + embedded Node runtime payload).
// Usage: node ./scripts/build-macos-app.mjs [--install] [--out <dir>]

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

const argv = process.argv.slice(2)
const installFlag = argv.includes('--install')
const outIdx = argv.indexOf('--out')
const outDir = outIdx >= 0 && argv[outIdx + 1]
  ? path.resolve(argv[outIdx + 1])
  : path.join(ROOT, 'src-tauri', 'target', 'release', 'bundle', 'macos')

const cargoPath = [
  path.join(os.homedir(), '.cargo', 'bin'),
  path.join(os.homedir(), '.local', 'bin'),
  '/opt/homebrew/bin',
  process.env.PATH,
].filter(Boolean).join(path.delimiter)

const env = { ...process.env, PATH: cargoPath }

// Always build: both tools are incremental, and reusing an existing output packs yesterday's shell or UI.
execFileSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'inherit', env })
const targetDir = path.join(ROOT, 'src-tauri', 'target') // named, so a CARGO_TARGET_DIR elsewhere cannot leave an old binary here
execFileSync('cargo', ['build', '--release', '--target-dir', targetDir], { cwd: path.join(ROOT, 'src-tauri'), stdio: 'inherit', env })
const binPath = path.join(targetDir, 'release', 'yunna-desktop')

const appDir = path.join(outDir, 'Yunna.app')
const contentsDir = path.join(appDir, 'Contents')
const macosDir = path.join(contentsDir, 'MacOS')
const resDir = path.join(contentsDir, 'Resources')
const payloadDir = path.join(resDir, 'yunna')

fs.rmSync(appDir, { recursive: true, force: true })
fs.mkdirSync(macosDir, { recursive: true })
fs.mkdirSync(payloadDir, { recursive: true })

fs.copyFileSync(binPath, path.join(macosDir, 'yunna-desktop'))
fs.chmodSync(path.join(macosDir, 'yunna-desktop'), 0o755)
fs.copyFileSync(path.join(ROOT, 'src-tauri', 'icons', 'icon.icns'), path.join(resDir, 'icon.icns'))

for (const entry of ['bin', 'server', 'dist', 'package.json', 'LICENSE', 'NOTICE']) {
  fs.cpSync(path.join(ROOT, entry), path.join(payloadDir, entry), { recursive: true })
}
const fontLicenseSrc = path.join(ROOT, 'src', 'assets', 'fonts', 'jetbrains-mono', 'LICENSE.txt')
if (fs.existsSync(fontLicenseSrc)) {
  const fontLicenseDest = path.join(payloadDir, 'src', 'assets', 'fonts', 'jetbrains-mono', 'LICENSE.txt')
  fs.mkdirSync(path.dirname(fontLicenseDest), { recursive: true })
  fs.copyFileSync(fontLicenseSrc, fontLicenseDest)
}

const infoPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>Yunna</string>
  <key>CFBundleExecutable</key>
  <string>yunna-desktop</string>
  <key>CFBundleIconFile</key>
  <string>icon</string>
  <key>CFBundleIdentifier</key>
  <string>com.yunna.desktop</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Yunna</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${pkg.version}</string>
  <key>CFBundleVersion</key>
  <string>${pkg.version}</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
`
fs.writeFileSync(path.join(contentsDir, 'Info.plist'), infoPlist, 'utf8')

if (process.platform === 'darwin') {
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', appDir], { stdio: 'inherit' })
}

console.log(`[yunna-app] Built signed bundle: ${appDir}`)

if (installFlag) {
  const sysApps = '/Applications'
  const userApps = path.join(os.homedir(), 'Applications')
  let destRoot = userApps
  try {
    fs.accessSync(sysApps, fs.constants.W_OK)
    destRoot = sysApps
  } catch {
    fs.mkdirSync(userApps, { recursive: true })
  }
  const destApp = path.join(destRoot, 'Yunna.app')
  fs.rmSync(destApp, { recursive: true, force: true })
  fs.cpSync(appDir, destApp, { recursive: true })
  if (process.platform === 'darwin') {
    execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', destApp], { stdio: 'inherit' })
  }
  console.log(`[yunna-app] Installed to: ${destApp}`)
}
