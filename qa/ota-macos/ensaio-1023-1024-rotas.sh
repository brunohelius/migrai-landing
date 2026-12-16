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
test "$GITHUB_REF" = refs/heads/codex/qa-ota-macos-1023-1024-staged
jq -e '.repository.private == false and .repository.full_name == "brunohelius/migrai-landing"' "$GITHUB_EVENT_PATH" >/dev/null
old=242bec4d9a9eb9a5a2f1686761aa0366c71d352e6e1abd600881ff3f9f7d0287
new=8240dff64c53c4e612e3f58e89a924e1bb3449a8d472f380a735a1cf5a97efc9
old_cd=0cda795b7e2175d75b26f225af81b9caefe9ebb6
new_cd=8aacb78559b952c2c24dc97c06a72508fb4f04d1
here=$(cd "$(dirname "$0")" && pwd)
root=$(mktemp -d "$RUNNER_TEMP/migrai-ota.XXXXXX")
export QA_ROOT="$root"
app='/Applications/MIGRAI Desktop.app'
test ! -e "$app" && test ! -L "$app"
test "$(df -k "$RUNNER_TEMP"|awk 'NR==2{print $4}')" -ge 9437184
base=https://github.com/brunohelius/migrai-landing/releases/download
old_url="$base/desktop-v1.0.23/Migrai-1.0.23-mac-arm64.dmg"
zip=Migrai-1.0.24-mac-arm64.zip
public_url=https://desktop.apps.migrai.com.br/updates/darwin/arm64/latest-mac.yml
download() { curl -fsSL --proto '=https' --proto-redir '=https' --retry 2 --connect-timeout 25 --max-time 540 "$1" -o "$2"; }
hash() { echo "$1  $2" | shasum -a 256 -c -; }
identity() {
  local version=$1 commit=$2 cdhash=$3 attrs
  test "$(lipo -archs "$app/Contents/MacOS/MIGRAI Desktop")" = arm64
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
if [[ "$QA_TEST_KIND" = clean ]]; then
export QA_FEED_MODE=staged-manifest
file=Migrai-1.0.24-mac-arm64.dmg
endpoint=https://desktop.apps.migrai.com.br/updates/darwin/arm64/$file
expected_url="$base/desktop-v1.0.24/$file"
code=$(curl -sSI --proto '=https' --max-time 35 -o "$root/headers" -w '%{http_code}' "$endpoint")
case "$code" in 302|307) ;; *) exit 1;; esac
location=$(sed -n 's/^[Ll]ocation: //p' "$root/headers" | tr -d '\r')
test "$location" = "$expected_url"
download "$endpoint" "$root/nova.dmg"
hash 477073bd0fe3d91f7e3b2b30ec121f9426afd648e02539c108b2c5493925573d "$root/nova.dmg"
test "$(stat -f%z "$root/nova.dmg")" -eq 899136728
echo "CLEAN_DMG_SHA256=477073bd0fe3d91f7e3b2b30ec121f9426afd648e02539c108b2c5493925573d"
echo "CLEAN_DMG_BYTES=899136728"
hash 0fa130a77f6175928c2aeaf51bf555556b0f68d05fc08b77613be5e3f85e143f "$here/latest-1.0.24.yml"
codesign --verify --strict "$root/nova.dmg"
xcrun stapler validate "$root/nova.dmg"
spctl --assess --type open --context context:primary-signature -vv "$root/nova.dmg" 2>&1 | grep -Fx 'source=Notarized Developer ID'
hdiutil attach -readonly -nobrowse -mountpoint "$root/image" "$root/nova.dmg"
test -d "$root/image/MIGRAI Desktop.app" && test ! -L "$root/image/MIGRAI Desktop.app"
ditto "$root/image/MIGRAI Desktop.app" "$root/Applications/MIGRAI Desktop.app"
hdiutil detach "$root/image"
sudo -n mv "$root/Applications/MIGRAI Desktop.app" "$app"
rm "$root/nova.dmg"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$app"

identity 1.0.24 "$new" "$new_cd"
download 'https://registry.npmjs.org/playwright-core/-/playwright-core-1.64.0.tgz' "$root/driver.tgz"
test "$(openssl dgst -sha512 -binary "$root/driver.tgz" |openssl base64 -A)" = 'T9r+MZkTECl2+oUcZ26YgZzTrYidTsIhYYkJix+6iDOymOb1FB2RLLSOxRGnZGv5DStt+aduIVbt+E8WygXYpg=='
tar -xzf "$root/driver.tgz" -C "$root/driver"

node "$here/ensaio-1023-1024-rotas.cjs"
echo "A instalação limpa 1.0.24 mostrou o login."
exit 0
fi
test "$QA_TEST_KIND" = update
download "$old_url" "$root/anterior.dmg"
hash 919e5691f098ee8442fd796a0c679f108a081f184544170a492ab6c384751c26 "$root/anterior.dmg"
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
identity 1.0.23 "$old" "$old_cd"
hash 0fa130a77f6175928c2aeaf51bf555556b0f68d05fc08b77613be5e3f85e143f "$here/latest-1.0.24.yml"
# The existing stable feed must still equal the approved 1.0.23 manifest.
download "$public_url" "$root/observed.yml"
hash 7f6bf93be91d0e47897196e9592b123fae6fc833b52714d7e9ea9c4911d44d86 "$root/observed.yml"
export QA_FEED_MODE=staged-manifest
# Confirm the target routes; the client itself fetches and verifies the archive.
site=https://desktop.apps.migrai.com.br/updates/darwin/arm64/
for asset in "$zip" "$zip.blockmap"; do
  expected_url="$base/desktop-v1.0.24/$asset"
  headers="$root/headers"
  code=$(curl -sSI --proto '=https' --max-time 35 -o "$headers" -w '%{http_code}' "$site$asset")
  case "$code" in 302|307) ;; *) echo "Redirecionamento inesperado $code"; exit 1;; esac
  location=$(sed -n 's/^[Ll]ocation: //p' "$headers" | tr -d '\r')
  test "$location" = "$expected_url"
  test "$(curl -fsSIL --proto '=https' --proto-redir '=https' --max-time 75 -o /dev/null -w '%{http_code}' "$site$asset")" = 200
done
cp "$here/latest-1.0.24.yml" "$root/feed/latest-mac.yml"
download 'https://registry.npmjs.org/playwright-core/-/playwright-core-1.64.0.tgz' "$root/driver.tgz"
test "$(openssl dgst -sha512 -binary "$root/driver.tgz" |openssl base64 -A)" = 'T9r+MZkTECl2+oUcZ26YgZzTrYidTsIhYYkJix+6iDOymOb1FB2RLLSOxRGnZGv5DStt+aduIVbt+E8WygXYpg=='
tar -xzf "$root/driver.tgz" -C "$root/driver"
echo "O ensaio usa $QA_FEED_MODE e aguarda a instalação pelo ShipIt."
echo "OTA_FEED_SHA256=0fa130a77f6175928c2aeaf51bf555556b0f68d05fc08b77613be5e3f85e143f"
node "$here/ensaio-1023-1024-rotas.cjs"
identity 1.0.24 "$new" "$new_cd"
echo "O aplicativo reabriu e foi verificado como 1.0.24."
