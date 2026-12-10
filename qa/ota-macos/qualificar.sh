#!/bin/bash
set -euo pipefail
test "${GITHUB_ACTIONS:-}" = true
test "${GITHUB_REPOSITORY:-}" = brunohelius/migrai-landing
test "$(uname -m)" = arm64
case "${QA_INITIAL_VERSION:-}" in
  1.0.4)
    previous_hash=8b8fa3105da528afe3f799f5c660865a8af0d651b68958e11301a3bc79a364f5
    previous_source=b0d6bdffbfe2683c5516f9bfeae00ae90f16dcab
    previous_cdhash=f0b5ae32af10fd37a87dfd8e9127bc9655c6abd6 ;;
  1.0.16)
    previous_hash=b03897d1d93addb2014180aba4ba7add7c533708875804c609808720a534f560
    previous_source=ffa6e5359f796ed92fa61d526e8e11094fb8b119
    previous_cdhash=4b4764e6c84db0cc3a2728aaf0847ad73c543b30 ;;
  *) exit 1 ;;
esac
here=$(cd "$(dirname "$0")" && pwd)
root=$(mktemp -d "$RUNNER_TEMP/migrai-ota.XXXXXX")
export QA_ROOT="$root"
app="/Applications/MIGRAI Desktop.app"
test ! -e "$app"
echo "Versão de teste e espaço antes da extração"
sw_vers
df -h "$RUNNER_TEMP"
echo "Limite de arquivos abertos: $(ulimit -n)"
mkdir -p "$root/Applications" "$root/driver" "$root/feed"
archive=Migrai-1.0.19-mac-arm64.zip
custody="$RUNNER_TEMP/migrai-custody"
check_identity() {
  local version=$1 source=$2 cdhash=$3 bundle=${4:-$app}
  if [ -n "$cdhash" ]; then [[ "$cdhash" =~ ^[a-f0-9]{40}$ ]]; else test "$version" = 1.0.4; fi
  test "$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "${bundle}/Contents/Info.plist")" = "$version"
  test "$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "${bundle}/Contents/Info.plist")" = br.com.migrai.desktop
  jq -e --arg s "$source" --arg v "$version" '.commit==$s and .baseVersion==$v and .dirty==false and .productVariant=="migrai"' "${bundle}/Contents/Resources/install-stamp.json" > /dev/null
  codesign --verify --deep --strict "${bundle}"
  local attrs
  attrs=$(codesign -dv --verbose=4 "${bundle}" 2>&1)
  grep -Fx "TeamIdentifier=9P837D8H22" <<<"$attrs"
  if [ -n "$cdhash" ]; then grep -Fx "CDHash=$cdhash" <<<"$attrs"; else grep -E '^CDHash=[a-f0-9]{40}$' <<<"$attrs"; fi
  xcrun stapler validate "${bundle}"
  spctl --assess --type execute -vv "${bundle}"
}
receipt="$here/candidata.json"
jq -e '.releaseId==476259014 and .commit=="64fdf4661fd9df1c37e89094eb1ba838082a3381"' "$receipt" > /dev/null
if [ "$QA_INITIAL_VERSION" = 1.0.16 ]; then
  curl -fsSL --proto '=https' --proto-redir '=https' --retry 2 https://migrai.com.br/downloads/arquivos/Migrai-1.0.16-mac-arm64.dmg -o "$root/old.dmg"
  echo "$previous_hash  $root/old.dmg" | shasum -a 256 -c -
  codesign --verify --strict "$root/old.dmg"
  xcrun stapler validate "$root/old.dmg"
  spctl --assess --type open --context context:primary-signature -vv "$root/old.dmg"
  mkdir "$root/image"
  hdiutil attach -readonly -nobrowse -mountpoint "$root/image" "$root/old.dmg"
  test -d "$root/image/MIGRAI Desktop.app" && test ! -L "$root/image/MIGRAI Desktop.app"
  ditto "$root/image/MIGRAI Desktop.app" "$root/Applications/MIGRAI Desktop.app"
  hdiutil detach "$root/image"
else
  curl -fsSL --proto '=https' --proto-redir '=https' --retry 2 https://desktop.apps.migrai.com.br/updates/darwin/arm64/Migrai-1.0.4-mac-arm64.zip -o "$root/old.zip"
  echo "$previous_hash  $root/old.zip" | shasum -a 256 -c -
  DITTOABORT=1 ditto -x -k "$root/old.zip" "$root/Applications"
fi
sudo -n mv "$root/Applications/MIGRAI Desktop.app" "$app"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$app"
check_identity "$QA_INITIAL_VERSION" "$previous_source" "$previous_cdhash"
origin="$custody/$archive"
case "${QA_ARCHIVE_FORMAT:-}" in
  original) mv "$origin" "$root/feed/$archive" ;;
  ditto)
    mkdir "$root/fonte" "$root/reextraido"
    DITTOABORT=1 ditto -x -k "$origin" "$root/fonte"
    candidate="$root/fonte/MIGRAI Desktop.app"
    test -d "$candidate" && test ! -L "$candidate"
    check_identity 1.0.19 "$(jq -er .commit "$receipt")" "$(jq -er .cdhash "$receipt")" "$candidate"
    DITTOABORT=1 ditto -c -k --sequesterRsrc --keepParent "$candidate" "$root/feed/$archive"
    DITTOABORT=1 ditto -x -k "$root/feed/$archive" "$root/reextraido"
    python3 -I "$here/comparar-arvore.py" "$candidate" "$root/reextraido/MIGRAI Desktop.app"
    check_identity 1.0.19 "$(jq -er .commit "$receipt")" "$(jq -er .cdhash "$receipt")" "$root/reextraido/MIGRAI Desktop.app"
    ;;
  *) exit 1 ;;
esac
# Both arms force the whole archive and use the same isolated manifest schema.
echo "Arquivo OTA servido, formato $QA_ARCHIVE_FORMAT"
shasum -a 256 "$root/feed/$archive"
sha512=$(openssl dgst -sha512 -binary "$root/feed/$archive" | openssl base64 -A)
size=$(stat -f '%z' "$root/feed/$archive")
cat > "$root/feed/latest-mac.yml" <<YAML
version: 1.0.19
files:
  - url: $archive
    sha512: $sha512
    size: $size
releaseDate: '2026-12-10T00:00:00.000Z'
YAML
curl -fsSL --retry 2 https://registry.npmjs.org/playwright-core/-/playwright-core-1.64.0.tgz -o "$root/driver.tgz"
test "$(openssl dgst -sha512 -binary "$root/driver.tgz" | openssl base64 -A)" = 'T9r+MZkTECl2+oUcZ26YgZzTrYidTsIhYYkJix+6iDOymOb1FB2RLLSOxRGnZGv5DStt+aduIVbt+E8WygXYpg=='
tar -xzf "$root/driver.tgz" -C "$root/driver"
qa_result=0
node "$here/qualificar.cjs" || qa_result=$?
if [[ "$qa_result" == 42 ]]; then
  echo 'A versão anterior abriu novamente após o ShipIt esgotar as tentativas.'
  exit 42
fi
if [[ "$qa_result" != 0 ]]; then
  echo 'Diagnóstico de leitura do pacote. A instalação não está aprovada.'
  df -h "$RUNNER_TEMP"
  /usr/bin/log show --last 5m --style compact --predicate '(process == "MIGRAI Desktop" OR process == "ShipIt" OR process == "syspolicyd" OR process == "trustd") AND (eventMessage CONTAINS[c] "signature" OR eventMessage CONTAINS[c] "verify" OR eventMessage CONTAINS[c] "validation" OR eventMessage CONTAINS[c] "resource")' 2>/dev/null | grep -Eo -- '-67[0-9]{3}|errSec[A-Za-z]+|NS(OSStatus|Cocoa|POSIX)ErrorDomain [0-9-]+|Code=[0-9-]+' | sort | uniq -c | tail -20 || true
  for copy in "$HOME/Library/Caches/br.com.migrai.desktop.ShipIt"/update.*/"MIGRAI Desktop.app"; do
    if [[ -d "$copy" && ! -L "$copy" ]]; then
      stat -f '%Sp %N' "$copy" "$copy/Contents" "$copy/Contents/Resources/app-update.yml" || true
      codesign --verify --deep --strict --verbose=2 "$copy" 2>&1 | tail -9 || true
    fi
  done
  parent=$(mktemp -d "$root/leitura.XXXXXX")
  ditto -x -k "$root/feed/$archive" "$parent"
  candidate="$parent/MIGRAI Desktop.app"
  test -d "$candidate" && test ! -L "$candidate"
  echo 'Segunda leitura integral do mesmo ZIP por ditto, sem instalação'
  stat -f '%Sp %N' "$candidate" "$candidate/Contents" "$candidate/Contents/Resources/app-update.yml"
  codesign --verify --deep --strict --verbose=2 "$candidate" 2>&1 | tail -12 || true
  requirement=$(codesign -d -r- "$app" 2>&1 | sed -n 's/^designated => //p')
  if [[ -n "$requirement" ]]; then
    codesign --verify --all-architectures --verbose=4 -R="$requirement" "$candidate" || true
  fi
  xcrun stapler validate "$candidate" || true
  spctl -a -t execute -vv "$candidate" || true
  echo 'Fim do diagnóstico, atualização não comprovada'
  for log in "$HOME/Library/Caches/br.com.migrai.desktop.ShipIt"/ShipIt_*.log; do
    if test -f "$log"; then tail -12 "$log" | cut -c1-420; fi
  done
  exit 1
fi
check_identity 1.0.19 "$(jq -er .commit "$receipt")" "$(jq -er .cdhash "$receipt")"
test ! -e "$app/Contents/Resources/migrai-portal/.env"
test ! -e "$app/Contents/Resources/migrai-portal/config.yaml"

echo '0c1a7821fa2854ff26b15aebd96ec9b3d535066dfe0db632c58facf142a6f0ad  /Applications/MIGRAI Desktop.app/Contents/Resources/app-update.yml' | shasum -a 256 -c -
test "$(stat -f %Lp "$app/Contents/Resources/app-update.yml")" = 644
