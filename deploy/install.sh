#!/usr/bin/env bash
# Instalace serveru ORCA NOTE na Debian nebo Ubuntu. Spouští se jen jednou, další verze stahuje orca-note update.
set -Eeuo pipefail
umask 027

ROOT=${ORCA_ROOT:-/opt/orca-note}
IMAGE_REPO=${IMAGE_REPO:-ghcr.io/adminphmedia/orca-note}
CHANNEL=${CHANNEL:-stable}

say() { printf '\n%s\n' "$*"; }
die() { printf 'Chyba: %s\n' "$*" >&2; exit 1; }
secret() { openssl rand -hex 32; }

main() {
  [ "$(id -u)" = 0 ] || die "spusť instalaci přes sudo"
  [ -f "$ROOT/config/orca.env" ] && die "server už je nainstalovaný. Novou verzi stáhne: sudo orca-note update"
  # Questions work also when the script arrives through a pipe.
  if [ -z "${ORCA_ADDRESS:-}" ]; then exec < /dev/tty || die "nastav ORCA_ADDRESS a ORCA_TLS, nebo spusť instalaci v terminálu"; fi

  if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1 || ! command -v python3 >/dev/null || ! command -v openssl >/dev/null; then
    command -v apt-get >/dev/null || die "chybí Docker s Compose a tento systém nemá apt"
    say "Instaluji Docker…"
    apt-get update -q
    apt-get install -y -q ca-certificates curl openssl python3
    command -v docker >/dev/null || apt-get install -y -q docker.io
    docker compose version >/dev/null 2>&1 || apt-get install -y -q docker-compose-v2 || apt-get install -y -q docker-compose-plugin || apt-get install -y -q docker-compose
  fi
  docker info >/dev/null 2>&1 || systemctl enable --now docker
  docker compose version >/dev/null 2>&1 || die "Docker Compose se nepodařilo nainstalovat"

  say "Stahuji server…"
  local reason
  if ! reason=$(docker pull -q "$IMAGE_REPO:$CHANNEL" 2>&1); then
    grep -qiE 'unauthorized|denied' <<< "$reason" || die "stažení se nepovedlo: $reason"
    say "Balíček na GitHubu je soukromý. Vytvoř si klíč na https://github.com/settings/tokens (classic, jen oprávnění read:packages)."
    local token; read -rsp "Klíč: " token; echo
    printf '%s' "$token" | docker login "${IMAGE_REPO%%/*}" -u orca-note --password-stdin
    docker pull -q "$IMAGE_REPO:$CHANNEL"
  fi
  local version; version=$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.version"}}' "$IMAGE_REPO:$CHANNEL")
  docker tag "$IMAGE_REPO:$CHANNEL" "orca-note:$version"

  local tls=${ORCA_TLS:-} address=${ORCA_ADDRESS:-} tunnel=${ORCA_TUNNEL_TOKEN:-} bind=0.0.0.0 site url
  if [ -z "$address" ]; then
    say "Jak se bude na server chodit?"
    echo "  1) vlastní doména, porty 80 a 443 vedou na tento server"
    echo "  2) Cloudflare Tunnel (bez otevřených portů)"
    echo "  3) jen v místní síti, s vlastním certifikátem"
    local c; read -rp "Volba [1]: " c
    case ${c:-1} in 1) tls=auto ;; 2) tls=tunnel ;; 3) tls=internal ;; *) die "neplatná volba" ;; esac
    read -rp "Adresa bez https:// (např. note.example.cz): " address
    if [ "$tls" = tunnel ]; then read -rsp "Token tunelu z Cloudflare: " tunnel; echo; fi
  fi
  [[ $address =~ ^[A-Za-z0-9.-]+$ ]] || die "neplatná adresa"
  url="https://$address"; site="https://$address"
  case $tls in
    auto|internal) ;;
    tunnel) site=:80; bind=127.0.0.1 ;;
    *) die "ORCA_TLS musí být auto, tunnel nebo internal" ;;
  esac

  install -d -m 755 "$ROOT"
  install -d -m 750 "$ROOT/updates" "$ROOT/certificates"
  install -d -m 755 "$ROOT/db" "$ROOT/backup-targets" "$ROOT/control" "$ROOT/control/out"
  # Group 10990 exists only for the worker container, so no other account on this machine can read the keys.
  install -d -m 750 -o 0 -g 10990 "$ROOT/config"
  install -d -m 700 -o 999 -g 999 "$ROOT/files" "$ROOT/backup" "$ROOT/backup/wal" "$ROOT/control/in"

  local ram buffers cache pg_password backup_password setup_token app_key
  ram=$(awk '/MemTotal/ {print int($2 / 1024)}' /proc/meminfo)
  buffers=$((ram / 8)); [ $buffers -lt 128 ] && buffers=128; [ $buffers -gt 4096 ] && buffers=4096
  cache=$((ram / 2))
  pg_password=$(secret); backup_password=$(secret); setup_token=$(openssl rand -hex 12); app_key=$(secret)
  cat > "$ROOT/config/orca.env" <<ENV
# Nastavení serveru ORCA NOTE. Aktualizace tento soubor nemění.
# Po změně spusť: sudo orca-note up
PUBLIC_URL=$url
SITE_ADDRESS=$site
SITE_HOST=$address
TLS_MODE=$tls
HTTP_BIND=$bind
TUNNEL_TOKEN=$tunnel
POSTGRES_PASSWORD=$pg_password
DATABASE_URL=postgres://orca:$pg_password@db:5432/orca_note
APP_KEY=$app_key
BACKUP_PASSWORD=$backup_password
SETUP_TOKEN=$setup_token
PG_SHARED_BUFFERS=${buffers}MB
PG_CACHE=${cache}MB
# Odesílání e-mailů, například smtps://jmeno:heslo@smtp.example.cz:465
SMTP_URL=
MAIL_FROM=
# Zařízení v místní síti, na která smí vést webhooky, oddělená čárkou
WEBHOOK_PRIVATE_HOSTS=
ENV
  chown 0:10990 "$ROOT/config/orca.env"; chmod 640 "$ROOT/config/orca.env"
  printf 'IMAGE_REPO=%s\nCHANNEL=%s\nORCA_IMAGE=orca-note:%s\n' "$IMAGE_REPO" "$CHANNEL" "$version" > "$ROOT/config/release.env"
  chown 0:10990 "$ROOT/config/release.env"; chmod 640 "$ROOT/config/release.env"

  local sheet=/root/orca-note-zachranny-list.txt
  (umask 077; cat > "$sheet" <<SHEET
ORCA NOTE – ZÁCHRANNÝ LIST ($(date +%F))
Ulož ho mimo tento server, například do správce hesel nebo vytištěný do trezoru.
Bez šifrovacího klíče záloh nejde zálohu ze Synology nikdy otevřít.

Adresa serveru:         $url
Šifrovací klíč záloh:   $backup_password
Hlavní klíč aplikace:   $app_key

Obnova na novém stroji: nainstaluj server znovu a spusť  sudo orca-note restore
SHEET
  )

  local tmp; tmp=$(mktemp)
  docker run --rm --network none --entrypoint cat "orca-note:$version" /app/deploy/orca-note > "$tmp"
  ORCA_ROOT=$ROOT bash "$tmp" unpack
  rm -f "$tmp"
  say "Spouštím server…"
  ORCA_ROOT=$ROOT /usr/local/bin/orca-note up
  ORCA_ROOT=$ROOT /usr/local/bin/orca-note check || true

  say "Hotovo. Server běží na $url (verze $version)."
  echo "Prvního správce založíš na $url/setup, instalační kód: $setup_token"
  echo "Záchranný list je v $sheet. Hned si ho ulož jinam a z disku ho pak smaž."
}
main "$@"
