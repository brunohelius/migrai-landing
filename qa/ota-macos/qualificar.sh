#!/bin/bash
set -euo pipefail
test "${GITHUB_ACTIONS:-}" = true
test "${GITHUB_REPOSITORY:-}" = brunohelius/migrai-landing
test "$(uname -m)" = arm64
case "${QA_INITIAL_VERSION:-}" in
  1.0.4)
    previous_hash=8b8fa3105da528afe3f799f5c660865a8af0d651b68958e11301a3bc79a364f5
    previous_source=b0d6bdffbfe2683c5516f9bfeae00ae90f16dcab
    previous_cdhash='' ;;
  1.0.16)
    previous_hash=add94d24531b3d92344eb624e48ccc29e7263625beb0378998855374154547f9
    previous_source=ffa6e5359f796ed92fa61d526e8e11094fb8b119
    previous_cdhash=4b4764e6c84db0cc3a2728aaf0847ad73c543b30 ;;
  1.0.17)
    previous_hash=163335377c831970e3c134038e012d9287fcd277beba573e78ff1104475f9bfb
    previous_source=33f274278e631237c97b9f5e3098997cedf0f771
    previous_cdhash=dc7e55034f051823d6b017f05ea2a4d806b063dd ;;
  *) exit 1 ;;
esac
here=$(cd "$(dirname "$0")" && pwd)
root=$(mktemp -d "$RUNNER_TEMP/migrai-ota.XXXXXX")
export QA_ROOT="$root"
app="/Applications/MIGRAI Desktop.app"
test ! -e "$app"
mkdir -p "$root/Applications" "$root/driver" "$root/feed"
archive=Migrai-1.0.18-mac-arm64.zip
custody="$RUNNER_TEMP/migrai-custody"
check_identity() {
  local version=$1 source=$2 cdhash=$3
  if [ -n "$cdhash" ]; then [[ "$cdhash" =~ ^[a-f0-9]{40}$ ]]; else test "$version" = 1.0.4; fi
  test "$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$app/Contents/Info.plist")" = "$version"
  test "$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$app/Contents/Info.plist")" = br.com.migrai.desktop
  jq -e --arg s "$source" --arg v "$version" '.commit==$s and .baseVersion==$v and .dirty==false and .productVariant=="migrai"' "$app/Contents/Resources/install-stamp.json" > /dev/null
  codesign --verify --deep --strict "$app"
  local attrs
  attrs=$(codesign -dv --verbose=4 "$app" 2>&1)
  grep -Fx "TeamIdentifier=9P837D8H22" <<<"$attrs"
  if [ -n "$cdhash" ]; then grep -Fx "CDHash=$cdhash" <<<"$attrs"; else grep -E '^CDHash=[a-f0-9]{40}$' <<<"$attrs"; fi
  xcrun stapler validate "$app"
  spctl --assess --type execute -vv "$app"
}
receipt="$here/candidata.json"
jq -e '.releaseId==476193189 and .commit=="a65a0164658fcab0a0c50b496abf12f7e0100442"' "$receipt" > /dev/null
if [ "$QA_INITIAL_VERSION" = 1.0.4 ]; then
  curl -fsSL --retry 2 https://desktop.apps.migrai.com.br/updates/darwin/arm64/Migrai-1.0.4-mac-arm64.zip -o "$root/old.zip"
elif [ "$QA_INITIAL_VERSION" = 1.0.16 ]; then
  curl -fsSL --retry 2 https://github.com/brunohelius/migrai-landing/releases/download/desktop-v1.0.16/Migrai-1.0.16-mac-arm64.zip -o "$root/old.zip"
else
  mv "$custody/old.zip" "$root/old.zip"
fi
echo "$previous_hash  $root/old.zip" | shasum -a 256 -c -
ditto -x -k "$root/old.zip" "$root/Applications"
sudo -n mv "$root/Applications/MIGRAI Desktop.app" "$app"
rm "$root/old.zip"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$app"
check_identity "$QA_INITIAL_VERSION" "$previous_source" "$previous_cdhash"
for name in "$archive" "$archive.blockmap"; do
  digest=$(jq -er --arg n "$name" '.assets[$n].sha256' "$receipt")
  mv "$custody/$name" "$root/feed/$name"
  echo "$digest  $root/feed/$name" | shasum -a 256 -c -
done
test -z "${MIGRAI_QA_RELEASE_URLS:-}"
sha512=$(openssl dgst -sha512 -binary "$root/feed/$archive" | openssl base64 -A)
size=$(stat -f '%z' "$root/feed/$archive")
cat > "$root/feed/latest-mac.yml" <<YAML
version: 1.0.18
files:
  - url: $archive
    sha512: $sha512
    size: $size
releaseDate: '2026-12-10T00:00:00.000Z'
YAML
curl -fsSL --retry 2 https://registry.npmjs.org/playwright-core/-/playwright-core-1.64.0.tgz -o "$root/driver.tgz"
test "$(openssl dgst -sha512 -binary "$root/driver.tgz" | openssl base64 -A)" = 'T9r+MZkTECl2+oUcZ26YgZzTrYidTsIhYYkJix+6iDOymOb1FB2RLLSOxRGnZGv5DStt+aduIVbt+E8WygXYpg=='
tar -xzf "$root/driver.tgz" -C "$root/driver"
if ! node "$here/qualificar.cjs"; then
  for log in "$HOME/Library/Caches/br.com.migrai.desktop.ShipIt"/ShipIt_*.log; do
    if test -f "$log"; then tail -12 "$log" | cut -c1-420; fi
  done
  exit 1
fi
check_identity 1.0.18 "$(jq -er .commit "$receipt")" "$(jq -er .cdhash "$receipt")"
test ! -e "$app/Contents/Resources/migrai-portal/.env"
test ! -e "$app/Contents/Resources/migrai-portal/config.yaml"
