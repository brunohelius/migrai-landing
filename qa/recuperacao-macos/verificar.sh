#!/bin/bash
set -euo pipefail
test "${GITHUB_ACTIONS:-}" = true
test "${GITHUB_REPOSITORY:-}" = brunohelius/migrai-landing
test "${QA_RUNNER_ENV:-}" = github-hosted
test "$(uname -s)" = Darwin
test "$(uname -m)" = arm64
test -n "${RUNNER_TEMP:-}"
test "$GITHUB_EVENT_NAME" = push
jq -e '.repository.private == false and .repository.full_name == "brunohelius/migrai-landing"' "$GITHUB_EVENT_PATH" >/dev/null
new=e47ba44fdd44e998d2acf771c23175ffd40219c7
new_cd=f29f2f04831470babb11fcbf469a829ab28258f5
test "$QA_INITIAL_VERSION" = 1.0.16
case "${QA_INITIAL_VERSION:-}" in
  1.0.4)
    old=b0d6bdffbfe2683c5516f9bfeae00ae90f16dcab
    old_cd=f0b5ae32af10fd37a87dfd8e9127bc9655c6abd6
    old_hash=8b8fa3105da528afe3f799f5c660865a8af0d651b68958e11301a3bc79a364f5
    old_url=https://desktop.apps.migrai.com.br/updates/darwin/arm64/Migrai-1.0.4-mac-arm64.zip
    ;;
  1.0.16)
    old=ffa6e5359f796ed92fa61d526e8e11094fb8b119
    old_cd=4b4764e6c84db0cc3a2728aaf0847ad73c543b30
    old_hash=b03897d1d93addb2014180aba4ba7add7c533708875804c609808720a534f560
    old_url=https://github.com/brunohelius/migrai-landing/releases/download/desktop-v1.0.16/Migrai-1.0.16-mac-arm64.dmg
    ;;
  *) exit 2 ;;
esac
here=$(cd "$(dirname "$0")" && pwd)
root=$(mktemp -d "$RUNNER_TEMP/migrai-ota.XXXXXX")
export QA_ROOT="$root"
app='/Applications/MIGRAI Desktop.app'
test ! -e "$app" && test ! -L "$app"
test "$(df -k "$RUNNER_TEMP"|awk 'NR==2{print $4}')" -ge 12582912
base=https://github.com/brunohelius/migrai-landing/releases/download
zip=Migrai-1.0.21-mac-arm64.zip
new_url="$base/desktop-v1.0.21/$zip"
public_url=https://desktop.apps.migrai.com.br/updates/darwin/arm64/latest-mac.yml
download() { curl -fsSL --proto '=https' --proto-redir '=https' --retry 2 --connect-timeout 25 --speed-limit 16384 --speed-time 60 --max-time 900 "$1" -o "$2"; }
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
if test "$QA_INITIAL_VERSION" = 1.0.4; then
  download "$old_url" "$root/anterior.zip"
  hash "$old_hash" "$root/anterior.zip"
  test "$(stat -f %z "$root/anterior.zip")" = 978499614
  DITTOABORT=1 ditto -x -k "$root/anterior.zip" "$root/Applications"
  rm "$root/anterior.zip"
else
  download "$old_url" "$root/anterior.dmg"
  hash "$old_hash" "$root/anterior.dmg"
  test "$(stat -f %z "$root/anterior.dmg")" = 896824637
  codesign --verify --strict "$root/anterior.dmg"
  xcrun stapler validate "$root/anterior.dmg"
  spctl --assess --type open --context context:primary-signature -vv "$root/anterior.dmg"
  hdiutil attach -readonly -nobrowse -mountpoint "$root/image" "$root/anterior.dmg"
  test -d "$root/image/MIGRAI Desktop.app" && test ! -L "$root/image/MIGRAI Desktop.app"
  ditto "$root/image/MIGRAI Desktop.app" "$root/Applications/MIGRAI Desktop.app"
  hdiutil detach "$root/image"
  rm "$root/anterior.dmg"
fi
test -d "$root/Applications/MIGRAI Desktop.app" && test ! -L "$root/Applications/MIGRAI Desktop.app"
sudo -n mv "$root/Applications/MIGRAI Desktop.app" "$app"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$app"
identity "$QA_INITIAL_VERSION" "$old" "$old_cd"

download 'https://registry.npmjs.org/playwright-core/-/playwright-core-1.64.0.tgz' "$root/driver.tgz"
test "$(openssl dgst -sha512 -binary "$root/driver.tgz" | openssl base64 -A)" = 'T9r+MZkTECl2+oUcZ26YgZzTrYidTsIhYYkJix+6iDOymOb1FB2RLLSOxRGnZGv5DStt+aduIVbt+E8WygXYpg=='
tar -xzf "$root/driver.tgz" -C "$root/driver"
node "$here/perfil.cjs" old
url='https://desktop.apps.migrai.com.br/updates/darwin/arm64/Migrai-1.0.21-mac-arm64.dmg'
download "$url" "$root/novo.dmg"
hash 5dcef969b0584dc551fdcdf4f29d1307d656ae53a16da2ca8dbfdc53ad4dea05 "$root/novo.dmg"
test "$(stat -f %z "$root/novo.dmg")" = 898343136
codesign --verify --strict "$root/novo.dmg"
xcrun stapler validate "$root/novo.dmg"
spctl --assess --type open --context context:primary-signature -vv "$root/novo.dmg"
hdiutil attach -readonly -nobrowse -mountpoint "$root/image" "$root/novo.dmg"
test -d "$root/image/MIGRAI Desktop.app" && test ! -L "$root/image/MIGRAI Desktop.app"
mkdir "$root/retorno" "$root/novo"
ditto "$root/image/MIGRAI Desktop.app" "$root/novo/MIGRAI Desktop.app"
hdiutil detach "$root/image"
test ! -e "$root/retorno/MIGRAI Desktop.app"
sudo -n mv "$app" "$root/retorno/MIGRAI Desktop.app"
sudo -n mv "$root/novo/MIGRAI Desktop.app" "$app"
identity 1.0.21 "$new" "$new_cd"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$app"
node "$here/perfil.cjs" new
echo 'Recuperação por DMG verificada. A instalação anterior foi conservada no runner descartável.'
