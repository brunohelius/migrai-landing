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
test "$(df -k "$RUNNER_TEMP"|awk 'NR==2{print $4}')" -ge 9437184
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
  # Fetch the large legacy archive concurrently, enforcing HTTPS, exact ranges,
  # expected total length, and the known full-file digest before extracting.
  python3 -I - "$old_url" "$root/anterior.zip" <<'PYDL'
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import os,subprocess,sys,shutil,re
url,out=sys.argv[1],Path(sys.argv[2]); total=978499614; blocks=16; width=(total+blocks-1)//blocks
def fetch(i):
    first=i*width;last=min(total-1,(i+1)*width-1)
    part=out.with_suffix('.p%02d'%i);head=out.with_suffix('.h%02d'%i)
    subprocess.run(['curl','-fsSL','--proto','=https','--proto-redir','=https','--connect-timeout','25','--max-time','480','--retry','2','--range',f'{first}-{last}','--max-filesize',str(last-first+1),'-D',str(head),url,'-o',str(part)],check=True)
    hdr=head.read_bytes().decode('latin1'); vals=re.findall(r'^content-range:\s*bytes\s+(\d+)-(\d+)/(\d+)',hdr,re.I|re.M)
    assert vals and tuple(map(int,vals[-1]))==(first,last,total) and part.stat().st_size==last-first+1
    return part,head
with ThreadPoolExecutor(max_workers=6) as pool:
    with out.open('xb') as joined:
        for part,header in pool.map(fetch,range(blocks)):
            with part.open('rb') as f: shutil.copyfileobj(f,joined,1024*1024)
            part.unlink(); header.unlink()
assert out.stat().st_size==total
PYDL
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
hash 8a5ee4cafdc59eae2e5f07781c13f38b4ed1eeb89e94fa29719294b68fb2d107 "$here/latest-1.0.21.yml"
# Probe the published descriptor without ever writing to it.
# A different stable version means only this disposable client's feed is staged.
curl -fsSL --proto '=https' --proto-redir '=https' --max-time 30 --max-filesize 16384 "$public_url" -o "$root/observed.yml" || :
if test -f "$root/observed.yml" && cmp -s "$here/latest-1.0.21.yml" "$root/observed.yml"; then
  export QA_FEED_MODE=production
else
  export QA_FEED_MODE=staged
fi
# Both runs require the real public releases. A private asset cannot qualify.
download "$new_url" "$root/feed/$zip"
hash e7ed10fb8fe76da5c8284ea174c47ef464d61f84e6d63a3fc83b82941a950267 "$root/feed/$zip"
test "$(stat -f %z "$root/feed/$zip")" = 934698601
cp "$here/latest-1.0.21.yml" "$root/feed/latest-mac.yml"
download 'https://registry.npmjs.org/playwright-core/-/playwright-core-1.64.0.tgz' "$root/driver.tgz"
test "$(openssl dgst -sha512 -binary "$root/driver.tgz" |openssl base64 -A)" = 'T9r+MZkTECl2+oUcZ26YgZzTrYidTsIhYYkJix+6iDOymOb1FB2RLLSOxRGnZGv5DStt+aduIVbt+E8WygXYpg=='
tar -xzf "$root/driver.tgz" -C "$root/driver"
echo "Modo de transporte: $QA_FEED_MODE; aplicação e reabertura usam ShipIt."
node "$here/ensaio-104-1016-1021.cjs"
identity 1.0.21 "$new" "$new_cd"
echo "O aplicativo reabriu e foi verificado como 1.0.21."

if ! jq -e ".buttonObserved == true" "$root/acao-interface-104.json" >/dev/null; then
  echo "O mecanismo nativo passou, mas a experiência pelo botão da versão 1.0.4 não foi aprovada."
  exit 68
fi
