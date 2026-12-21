import { execFileSync } from 'node:child_process'

export function beforePack({ packager }) {
  const options = { cwd: packager.projectDir, stdio: 'inherit' }
  execFileSync('bash', ['scripts/build-mobile.sh'], options)
  execFileSync('xcrun', ['swiftc', '-parse-as-library', '-swift-version', '6', '-O', 'native/dock/OrbitDock.swift', '-o', 'resources/bin/orbit-dock'], options)
  // electron-builder renames every .icon catalog entry to "Icon". Keep AppIcon's own name so the
  // upgrade changes the icon macOS looks up, once. Both the catalog and the DMG icon come from it.
  execFileSync('actool', [
    'build/AppIcon.icon', '--compile', 'resources/bin', '--app-icon', 'AppIcon',
    '--platform', 'macosx', '--target-device', 'mac', '--minimum-deployment-target', '26.0',
    '--output-partial-info-plist', 'resources/bin/AppIcon.plist',
  ], options)
}
