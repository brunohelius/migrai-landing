#!/bin/bash
set -euo pipefail
trap 'printf "Verificação interrompida na linha %s.\n" "$LINENO"' ERR
test "${GITHUB_ACTIONS:-}" = true
test "${GITHUB_REPOSITORY:-}" = brunohelius/migrai-landing
test "${QA_RUNNER_ENV:-}" = github-hosted
test "$(uname -s)" = Darwin
test "$(uname -m)" = arm64
test -n "${RUNNER_TEMP:-}"
test "$GITHUB_EVENT_NAME" = push
test "$GITHUB_REF" = refs/heads/codex/qa-ota-macos-1021-1022-staged
jq -e '.repository.private == false and .repository.full_name == "brunohelius/migrai-landing"' "$GITHUB_EVENT_PATH" >/dev/null
old=fb1e153c6be13b79d1d1989615161eaec74e738a31e5fd7317bb373fd7119d58
new=d61c608360287372bf8171da17df039a07959fc717f5e90c0e78715f915b3a1d
old_cd=f29f2f04831470babb11fcbf469a829ab28258f5
new_cd=afdbc59ee59f82d9c2df43695439fbfa17cd04f8
here=$(cd "$(dirname "$0")" && pwd)
root=$(mktemp -d "$RUNNER_TEMP/migrai-ota.XXXXXX")
export QA_ROOT="$root"
app='/Applications/MIGRAI Desktop.app'
test ! -e "$app" && test ! -L "$app"
test "$(df -k "$RUNNER_TEMP"|awk 'NR==2{print $4}')" -ge 9437184
base=https://github.com/brunohelius/migrai-landing/releases/download
old_url="$base/desktop-v1.0.21/Migrai-1.0.21-mac-arm64.dmg"
zip=Migrai-1.0.22-mac-arm64.zip
public_url=https://desktop.apps.migrai.com.br/updates/darwin/arm64/latest-mac.yml
download() { curl -fsSL --proto '=https' --proto-redir '=https' --retry 2 --connect-timeout 25 --max-time 540 "$1" -o "$2"; }
hash() { echo "$1  $2" | shasum -a 256 -c -; }
identity() {
  local version=$1 commit=$2 cdhash=$3 attrs
  test "$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$app/Contents/Info.plist")" = "$version"
  test "$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$app/Contents/Info.plist")" = br.com.migrai.desktop
  local observed
  observed=$(jq -er --arg v "$version" 'select(.baseVersion==$v and .dirty==false and .productVariant=="migrai") | .commit' "$app/Contents/Resources/install-stamp.json")
  test "$(printf '%s' "$observed" | shasum -a 256 | cut -d' ' -f1)" = "$commit"
  attrs=$(codesign -dv --verbose=4 "$app" 2>&1)
  grep -Fx "CDHash=$cdhash" <<< "$attrs"
  local team
  team=$(sed -n 's/^TeamIdentifier=//p' <<< "$attrs")
  test "$(printf '%s' "$team" | shasum -a 256 | cut -d' ' -f1)" = '51f50ad454760d83d43e0cda9461f68c779154403dac0e27148f90a5deeb3c1c'
  codesign --verify --deep --strict "$app"
  xcrun stapler validate "$app"
  spctl --assess --type execute -vv "$app" 2>&1 | grep -Fx 'source=Notarized Developer ID'
}
mkdir "$root"/{driver,image,Applications,feed}
download "$old_url" "$root/anterior.dmg"
hash 5dcef969b0584dc551fdcdf4f29d1307d656ae53a16da2ca8dbfdc53ad4dea05 "$root/anterior.dmg"
codesign --verify --strict "$root/anterior.dmg"
xcrun stapler validate "$root/anterior.dmg"
spctl --assess --type open --context context:primary-signature -vv "$root/anterior.dmg" 2>&1 | grep -Fx 'source=Notarized Developer ID'
hdiutil attach -readonly -nobrowse -mountpoint "$root/image" "$root/anterior.dmg"
test -d "$root/image/MIGRAI Desktop.app" && test ! -L "$root/image/MIGRAI Desktop.app"
ditto "$root/image/MIGRAI Desktop.app" "$root/Applications/MIGRAI Desktop.app"
hdiutil detach "$root/image"
sudo -n mv "$root/Applications/MIGRAI Desktop.app" "$app"
rm "$root/anterior.dmg"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$app"
identity 1.0.21 "$old" "$old_cd"
hash b13c73bc5ec81146274a823ae501db80adf131af4547475d0cd2450a9ffc4702 "$here/latest-1.0.22.yml"
# The existing stable feed must still equal the approved 1.0.21 manifest.
download "$public_url" "$root/observed.yml"
hash ac3179653402b05714b5607f95629e01b84b356cf2e7b994cb38831e60d6464b "$root/observed.yml"
export QA_FEED_MODE=staged-manifest
# Confirm the target routes; the client itself fetches and verifies the archive.
site=https://desktop.apps.migrai.com.br/updates/darwin/arm64/
for asset in "$zip" "$zip.blockmap"; do
  expected_url="$base/desktop-v1.0.22/$asset"
  headers="$root/headers"
  code=$(curl -sSI --proto '=https' --max-time 35 -o "$headers" -w '%{http_code}' "$site$asset")
  case "$code" in 302|307) ;; *) echo "Redirecionamento inesperado $code"; exit 1;; esac
  location=$(sed -n 's/^[Ll]ocation: //p' "$headers" | tr -d '\r')
  test "$location" = "$expected_url"
  test "$(curl -fsSIL --proto '=https' --proto-redir '=https' --max-time 75 -o /dev/null -w '%{http_code}' "$site$asset")" = 200
done
cp "$here/latest-1.0.22.yml" "$root/feed/latest-mac.yml"
download 'https://registry.npmjs.org/playwright-core/-/playwright-core-1.64.0.tgz' "$root/driver.tgz"
test "$(openssl dgst -sha512 -binary "$root/driver.tgz" |openssl base64 -A)" = 'T9r+MZkTECl2+oUcZ26YgZzTrYidTsIhYYkJix+6iDOymOb1FB2RLLSOxRGnZGv5DStt+aduIVbt+E8WygXYpg=='
tar -xzf "$root/driver.tgz" -C "$root/driver"
echo "O ensaio usa $QA_FEED_MODE e aguarda a instalação pelo ShipIt."
echo "OTA_FEED_SHA256=b13c73bc5ec81146274a823ae501db80adf131af4547475d0cd2450a9ffc4702"
node "$here/ensaio-1021-1022-rotas.cjs"
identity 1.0.22 "$new" "$new_cd"
echo "O aplicativo reabriu e foi verificado como 1.0.22."
