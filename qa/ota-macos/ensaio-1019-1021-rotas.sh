#!/bin/bash
set -euo pipefail
test "${GITHUB_ACTIONS:-}" = true
test "${GITHUB_REPOSITORY:-}" = brunohelius/migrai-landing
test "${QA_RUNNER_ENV:-}" = github-hosted
test "$(uname -s)" = Darwin
test "$(uname -m)" = arm64
test -n "${RUNNER_TEMP:-}"
curl -fsSL --proto '=https' https://api.github.com/repos/brunohelius/migrai-landing | jq -e '.private == false and .full_name == "brunohelius/migrai-landing"' > /dev/null
old=64fdf4661fd9df1c37e89094eb1ba838082a3381
new=e47ba44fdd44e998d2acf771c23175ffd40219c7
old_cd=64c3894f622ccefedb0d7b41f9a82d6e21413674
new_cd=f29f2f04831470babb11fcbf469a829ab28258f5
here=$(cd "$(dirname "$0")" && pwd)
root=$(mktemp -d "$RUNNER_TEMP/migrai-ota.XXXXXX")
export QA_ROOT="$root"
app='/Applications/MIGRAI Desktop.app'
test ! -e "$app" && test ! -L "$app"
test "$(df -k "$RUNNER_TEMP"|awk 'NR==2{print $4}')" -ge 9437184
base=https://github.com/brunohelius/migrai-landing/releases/download
old_url="$base/desktop-v1.0.19/Migrai-1.0.19-mac-arm64.dmg"
zip=Migrai-1.0.21-mac-arm64.zip
public_url=https://desktop.apps.migrai.com.br/updates/darwin/arm64/latest-mac.yml
download() { curl -fsSL --proto '=https' --proto-redir '=https' --retry 2 --connect-timeout 25 --max-time 540 "$1" -o "$2"; }
hash() { echo "$1  $2" | shasum -a 256 -c -; }
identity() {
  local version=$1 commit=$2 cdhash=$3 attrs
  test "$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$app/Contents/Info.plist")" = "$version"
  test "$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$app/Contents/Info.plist")" = br.com.migrai.desktop
  jq -e --arg s "$commit" --arg v "$version" '.commit==$s and .baseVersion==$v and .dirty==false and .productVariant=="migrai"' "$app/Contents/Resources/install-stamp.json" >/dev/null
  attrs=$(codesign -dv --verbose=4 "$app" 2>&1)
  grep -Fx "CDHash=$cdhash" <<< "$attrs"
  grep -Fx "TeamIdentifier=9P837D8H22" <<< "$attrs"
  codesign --verify --deep --strict "$app"
  xcrun stapler validate "$app"
  spctl --assess --type execute -vv "$app"
}
mkdir "$root"/{driver,image,Applications,feed}
download "$old_url" "$root/anterior.dmg"
hash cd445cfa5bcfb1c1e00b668d1f81785e09356487c9759af27b8634eb04008c2c "$root/anterior.dmg"
codesign --verify --strict "$root/anterior.dmg"
xcrun stapler validate "$root/anterior.dmg"
spctl --assess --type open --context context:primary-signature -vv "$root/anterior.dmg"
hdiutil attach -readonly -nobrowse -mountpoint "$root/image" "$root/anterior.dmg"
test -d "$root/image/MIGRAI Desktop.app" && test ! -L "$root/image/MIGRAI Desktop.app"
ditto "$root/image/MIGRAI Desktop.app" "$root/Applications/MIGRAI Desktop.app"
hdiutil detach "$root/image"
sudo -n mv "$root/Applications/MIGRAI Desktop.app" "$app"
rm "$root/anterior.dmg"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$app"
identity 1.0.19 "$old" "$old_cd"
hash ac3179653402b05714b5607f95629e01b84b356cf2e7b994cb38831e60d6464b "$here/latest-1.0.21.yml"
# Probe the published descriptor without ever writing to it.
# A different stable version means only this disposable client's feed is staged.
curl -fsSL --proto '=https' --proto-redir '=https' --max-time 30 --max-filesize 16384 "$public_url" -o "$root/observed.yml" || :
if test -f "$root/observed.yml" && cmp -s "$here/latest-1.0.21.yml" "$root/observed.yml"; then
  export QA_FEED_MODE=production
else
  export QA_FEED_MODE=staged-manifest
fi
# Confirm the target routes; the client itself fetches and verifies the archive.
site=https://desktop.apps.migrai.com.br/updates/darwin/arm64/
for asset in "$zip" "$zip.blockmap"; do
  expected_url="$base/desktop-v1.0.21/$asset"
  headers="$root/headers"
  code=$(curl -sSI --proto '=https' --max-time 35 -o "$headers" -w '%{http_code}' "$site$asset")
  case "$code" in 302|307) ;; *) echo "Redirecionamento inesperado $code"; exit 1;; esac
  location=$(sed -n 's/^[Ll]ocation: //p' "$headers" | tr -d '\r')
  test "$location" = "$expected_url"
  test "$(curl -fsSIL --proto '=https' --proto-redir '=https' --max-time 75 -o /dev/null -w '%{http_code}' "$site$asset")" = 200
done
cp "$here/latest-1.0.21.yml" "$root/feed/latest-mac.yml"
download 'https://registry.npmjs.org/playwright-core/-/playwright-core-1.64.0.tgz' "$root/driver.tgz"
test "$(openssl dgst -sha512 -binary "$root/driver.tgz" |openssl base64 -A)" = 'T9r+MZkTECl2+oUcZ26YgZzTrYidTsIhYYkJix+6iDOymOb1FB2RLLSOxRGnZGv5DStt+aduIVbt+E8WygXYpg=='
tar -xzf "$root/driver.tgz" -C "$root/driver"
echo "Modo de transporte: $QA_FEED_MODE; aplicação e reabertura usam ShipIt."
node "$here/ensaio-1019-1021-rotas.cjs"
identity 1.0.21 "$new" "$new_cd"
echo "O aplicativo reabriu e foi verificado como 1.0.21."
