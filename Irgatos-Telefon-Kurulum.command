#!/bin/bash
# One-time setup for the Irgatos iPhone app: fork remotes, Cloudflare relay, Irgatos settings, rebuild.
# The relay token is generated here and never printed.
set -uo pipefail
cd "$(dirname "$0")" || exit 1
ROOT="$PWD"
step() { printf '\n== %s\n' "$1"; }
fail() { printf '\nKurulum durdu: %s\n' "$1" >&2; read -r -p "Pencereyi kapatmak için Enter: "; exit 1; }

step "1/5 iPhone fork'u: upstream bağlantısı"
FORK="$HOME/Documents/GitHub/codync"
if [[ -d "$FORK/.git" ]]; then
  git -C "$FORK" remote get-url upstream >/dev/null 2>&1 \
    || git -C "$FORK" remote add upstream https://github.com/leepokai/Codync.git
  git -C "$FORK" fetch upstream --quiet && echo "upstream hazır: $(git -C "$FORK" remote get-url upstream)"
else
  echo "Fork klonu bulunamadı ($FORK), bu adım atlandı."
fi

step "2/5 GitHub: varsayılan dal irgatos"
if command -v gh >/dev/null && gh auth status >/dev/null 2>&1; then
  gh repo edit wegvon/codync --default-branch irgatos && echo "Varsayılan dal: irgatos"
else
  echo "gh yok ya da giriş yapılmamış; bu adımı Claude tarayıcıdan yapacak."
fi

step "3/5 Cloudflare relay"
cd "$ROOT/vendor/codync/relay-worker" || fail "relay-worker klasörü yok"
npm ci --no-audit --no-fund >/dev/null || fail "npm ci başarısız"
export WRANGLER_SEND_METRICS=false
if ! npx wrangler whoami 2>/dev/null | grep -qi "associated with"; then
  echo "Tarayıcıda Cloudflare izin sayfası açılacak; 'Allow' de."
  npx wrangler login || fail "Cloudflare girişi yapılamadı"
fi
DEPLOY_LOG="$(mktemp)"
npx wrangler deploy 2>&1 | tee "$DEPLOY_LOG"
[[ ${PIPESTATUS[0]} -eq 0 ]] || fail "wrangler deploy başarısız"
RELAY_URL="$(grep -Eo 'https://[A-Za-z0-9.-]+\.workers\.dev' "$DEPLOY_LOG" | head -1)"
rm -f "$DEPLOY_LOG"
[[ -n "$RELAY_URL" ]] || fail "Relay adresi deploy çıktısında bulunamadı"
TOKEN="$(openssl rand -hex 32)"
printf '%s' "$TOKEN" | npx wrangler secret put RELAY_TOKEN >/dev/null || fail "RELAY_TOKEN kaydedilemedi"
echo "Relay: $RELAY_URL (token ayarlandı, gösterilmiyor)"

step "4/5 Irgatos ayarları: iPhone uygulaması açık + relay"
# Irgatos reads both files from its data folder itself; phone-link/ under it holds the keys.
DIR="$HOME/Library/Application Support/com.irgatos.desktop"
mkdir -p "$DIR"
( umask 077; printf '%s' "$TOKEN" > "$DIR/phone-link-relay.token" )
chmod 600 "$DIR/phone-link-relay.token"
unset TOKEN
node -e '
const fs=require("fs"),p=process.argv[1];
let c={}; try{c=JSON.parse(fs.readFileSync(p,"utf8"))}catch{}
c.enabled=true; c.relayUrl=process.argv[2];
fs.writeFileSync(p+".tmp",JSON.stringify(c,null,2)); fs.renameSync(p+".tmp",p);
' "$DIR/phone-link.json" "$RELAY_URL"
curl -sS "$RELAY_URL/" -o /dev/null -w "Relay yanıt veriyor (HTTP %{http_code})\n" || echo "Relay'e henüz ulaşılamadı (birkaç dakika sürebilir)."
printf '%s\n' "$RELAY_URL" > "$ROOT/.phone-link-tmp/relay-url.txt" 2>/dev/null || true

step "5/5 Irgatos yeniden derleniyor"
cd "$ROOT" || exit 1
if bash scripts/update-local-macos.sh; then
  printf '\nHepsi tamam. Bu pencereyi kapatabilirsin.\n'
else
  printf '\nDerleme tamamlanamadı; yukarıdaki hatayı Claude ile paylaş.\n'
fi
read -r -p "Pencereyi kapatmak için Enter: "
