#!/bin/bash
set -euo pipefail
test "${GITHUB_ACTIONS:-}" = true
test "${GITHUB_REPOSITORY:-}" = brunohelius/migrai-landing
test "$(uname -m)" = arm64
root=$(mktemp -d "$RUNNER_TEMP/migrai-ota.XXXXXX")
export QA_ROOT="$root"
app="/Applications/MIGRAI Desktop.app"
test ! -e "$app"
mkdir -p "$root/Applications" "$root/driver" "$root/profile" "$root/runtime" "$root/feed"
before=https://desktop.apps.migrai.com.br/updates/darwin/arm64/Migrai-1.0.4-mac-arm64.zip
release=https://github.com/brunohelius/migrai-landing/releases/download/desktop-v1.0.16
archive=Migrai-1.0.16-mac-arm64.zip
curl --fail --location --silent --show-error --retry 2 "$before" -o "$root/old.zip"
echo "8b8fa3105da528afe3f799f5c660865a8af0d651b68958e11301a3bc79a364f5  $root/old.zip" | shasum -a 256 -c -
ditto -x -k "$root/old.zip" "$root/Applications"
sudo -n mv "$root/Applications/MIGRAI Desktop.app" "$app"
rm "$root/old.zip"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$app"
df -h "$root" "$app"
function verify_app() {
  local expected=$1
  test "$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$app/Contents/Info.plist")" = "$expected"
  test "$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$app/Contents/Info.plist")" = br.com.migrai.desktop
  codesign --verify --deep --strict "$app"
  codesign -dv --verbose=4 "$app" 2>&1 | grep -Fx 'TeamIdentifier=9P837D8H22'
  xcrun stapler validate "$app"
  spctl --assess --type execute -vv "$app"
}
verify_app 1.0.4
curl --fail --location --silent --show-error --retry 2 "$release/$archive" -o "$root/feed/$archive"
echo "add94d24531b3d92344eb624e48ccc29e7263625beb0378998855374154547f9  $root/feed/$archive" | shasum -a 256 -c -
curl --fail --location --silent --show-error --retry 2 "$release/$archive.blockmap" -o "$root/feed/$archive.blockmap"
echo "f0f2c8204224d52cea3000dbc3de42269c60c2f6b95fcc77f67fb89f8e5fbf81  $root/feed/$archive.blockmap" | shasum -a 256 -c -
cp qa/ota-macos/latest-mac.yml "$root/feed/latest-mac.yml"
echo "a9ea69bbffe829044cb1b1d004f2e21489e5b68d0d85dd90bbf55edcacee2762  $root/feed/latest-mac.yml" | shasum -a 256 -c -
curl -fsSL --retry 2 https://registry.npmjs.org/playwright-core/-/playwright-core-1.64.0.tgz -o "$root/driver.tgz"
test "$(openssl dgst -sha512 -binary "$root/driver.tgz" | openssl base64 -A)" = 'T9r+MZkTECl2+oUcZ26YgZzTrYidTsIhYYkJix+6iDOymOb1FB2RLLSOxRGnZGv5DStt+aduIVbt+E8WygXYpg=='
tar -xzf "$root/driver.tgz" -C "$root/driver"
if ! node qa/ota-macos/qualificar.cjs; then
  /usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$app/Contents/Info.plist" || true
  df -h "$app"
  /bin/ls -la "$HOME/Library/Caches/br.com.migrai.desktop.ShipIt/" 2>/dev/null || true
  for f in "$HOME/Library/Caches/br.com.migrai.desktop.ShipIt/ShipIt_stderr.log" "$HOME/Library/Caches/br.com.migrai.desktop.ShipIt/ShipIt_stdout.log"; do
    if test -f "$f"; then grep -Ei 'error|failed|install|launch|abort|disk|code sign' "$f" | tail -15 | cut -c1-420 || true; fi
  done
  if test -d "$HOME/Library/Caches/br.com.migrai.desktop.ShipIt"; then
    du -hd 2 "$HOME/Library/Caches/br.com.migrai.desktop.ShipIt" | tail -10
  fi
  /usr/bin/log show --style compact --info --last 10m --predicate 'process == "ShipIt" AND (eventMessage CONTAINS[c] "error" OR eventMessage CONTAINS[c] "install" OR eventMessage CONTAINS[c] "launch")' 2>/dev/null | tail -20 | cut -c1-420 || true
  exit 1
fi
verify_app 1.0.16
codesign -dv --verbose=4 "$app" 2>&1 | grep -Fx 'CDHash=4b4764e6c84db0cc3a2728aaf0847ad73c543b30'
