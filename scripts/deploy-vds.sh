#!/usr/bin/env bash
set -euo pipefail

echo "=================================================="
echo "  ULUDOTT WEB - VDS Canlı Dağıtım Betiği"
echo "=================================================="

# 1. Proje dizini tespiti
DEPLOY_DIR="/srv/uludott"
if [ -d "/srv/uludott/current" ]; then
  DEPLOY_DIR="/srv/uludott/current"
fi

echo "==> Dağıtım dizini: $DEPLOY_DIR"
cd "$DEPLOY_DIR"

# 2. Eşzamanlı dağıtım kilidi (flock)
mkdir -p "$DEPLOY_DIR/.local"
LOCK_FILE="${ULUDOTT_DEPLOY_LOCK:-$DEPLOY_DIR/.local/deploy.lock}"
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "HATA: Başka bir dağıtım süreci şu anda çalışıyor ($LOCK_FILE)." >&2
  exit 1
fi

RUNTIME_ENV_FILE="${ULUDOTT_RUNTIME_ENV:-/etc/uludott/runtime.env}"
PERSISTENT_UPLOADS_DIR="${ULUDOTT_UPLOADS_DIR:-/srv/uludott/shared/uploads}"

# 3. Git güncellemelerini çek
echo "==> 'uludott-web-final' dalından son sürüm çekiliyor..."
git fetch origin uludott-web-final
git checkout uludott-web-final
git pull --ff-only origin uludott-web-final

# 4. Bağımlılıkları güncelle (runtime.env bu aşamaya sızdırılmaz)
echo "==> Bağımlılıklar yükleniyor (pnpm install)..."
pnpm install --frozen-lockfile

# 5. Üretim derlemesi (migration öncesinde alınır; runtime.env sızdırılmaz)
echo "==> Next.js üretim derlemesi alınıyor (pnpm build)..."
pnpm build

# 6. Veritabanı şema geçişleri (runtime.env yalnızca izole alt kabukta yüklenir)
run_with_runtime_env() {
  if [ -f "$RUNTIME_ENV_FILE" ]; then
    if [ ! -r "$RUNTIME_ENV_FILE" ]; then
      echo "HATA: $RUNTIME_ENV_FILE okunamıyor." >&2
      exit 1
    fi
    (
      set -a
      # shellcheck source=/dev/null
      source "$RUNTIME_ENV_FILE"
      set +a
      "$@"
    )
  else
    "$@"
  fi
}

echo "==> Veritabanı şeması güncelleniyor (pnpm db:migrate)..."
run_with_runtime_env pnpm db:migrate

# SKS senkronizasyonu yalnızca açık kimlik bilgileri tanımlıysa çalışır; hata yutulmaz.
run_with_runtime_env bash -euo pipefail -c '
  if [ -n "${BUU_SKS_USERNAME:-}" ] && [ -n "${BUU_SKS_PASSWORD:-}" ]; then
    echo "==> SKS Topluluk Üye verileri senkronize ediliyor (pnpm db:sync:sks)..."
    pnpm db:sync:sks
  else
    echo "==> BUU_SKS_USERNAME/BUU_SKS_PASSWORD tanımlı değil; db:sync:sks atlandı."
  fi
'

# 7. Standalone statik varlıkları güncelle (kalıcı uploads dizinini koruyarak)
if [ -d ".next/standalone" ]; then
  echo "==> Standalone statik varlıklar güncelleniyor..."
  mkdir -p .next/standalone/.next .next/standalone/public
  rm -rf .next/standalone/.next/static
  cp -R .next/static .next/standalone/.next/static

  for entry in public/* public/.[!.]* public/..?*; do
    [ -e "$entry" ] || continue
    name=$(basename "$entry")
    [ "$name" = "uploads" ] && continue
    rm -rf ".next/standalone/public/$name"
    cp -R "$entry" ".next/standalone/public/$name"
  done

  mkdir -p "$PERSISTENT_UPLOADS_DIR"
  if [ -L ".next/standalone/public/uploads" ]; then
    echo "    ! Eski uploads symlink kaldırılıyor; gerçek dizin ve ULUDOTT_UPLOADS_DIR kullanılmalı."
    rm -f .next/standalone/public/uploads
  fi
  mkdir -p .next/standalone/public/uploads
  if [ -d "public/uploads" ]; then
    cp -an public/uploads/. "$PERSISTENT_UPLOADS_DIR/"
    cp -an public/uploads/. .next/standalone/public/uploads/
  fi
  if [ -d "$PERSISTENT_UPLOADS_DIR" ]; then
    cp -an .next/standalone/public/uploads/. "$PERSISTENT_UPLOADS_DIR/"
  fi
  echo "    ✓ Uploads gerçek dizin olarak korundu; runtime.env içinde ULUDOTT_UPLOADS_DIR=$PERSISTENT_UPLOADS_DIR ayarlı olmalıdır."
  if [ -f "$RUNTIME_ENV_FILE" ] && ! grep -q '^ULUDOTT_UPLOADS_DIR=' "$RUNTIME_ENV_FILE"; then
    echo "    ! UYARI: $RUNTIME_ENV_FILE içinde ULUDOTT_UPLOADS_DIR tanımlı değil!" >&2
  fi
fi

# 8. Servisleri yeniden başlat ve aktif olduklarını doğrula
echo "==> Servisler yeniden başlatılıyor..."
WEB_UNIT=""
if systemctl cat uludott-web.service >/dev/null 2>&1; then
  WEB_UNIT="uludott-web"
elif systemctl cat uludott.service >/dev/null 2>&1; then
  WEB_UNIT="uludott"
else
  echo "HATA: uludott-web.service veya uludott.service bulunamadı." >&2
  exit 1
fi

systemctl restart "$WEB_UNIT"
if ! systemctl is-active --quiet "$WEB_UNIT"; then
  echo "HATA: $WEB_UNIT servisi yeniden başlatıldıktan sonra aktif değil." >&2
  exit 1
fi
echo "    ✓ $WEB_UNIT yeniden başlatıldı ve aktif."

if systemctl cat uludott-worker.service >/dev/null 2>&1; then
  systemctl restart uludott-worker
  if ! systemctl is-active --quiet uludott-worker; then
    echo "HATA: uludott-worker servisi yeniden başlatıldıktan sonra aktif değil." >&2
    exit 1
  fi
  echo "    ✓ uludott-worker yeniden başlatıldı ve aktif."
fi

# 9. Sağlık kontrolü (HTTP loopback, -k yok, --max-time 10, başarısızlıkta çıkış kodu 1)
echo "==> Sağlık kontrolü yapılıyor (http://127.0.0.1:3000/)..."
HEALTH_URL="http://127.0.0.1:3000/"
HTTP_CODE="000"
for attempt in $(seq 1 10); do
  HTTP_CODE=$(curl -sS --max-time 10 -o /dev/null -w "%{http_code}" "$HEALTH_URL" || true)
  [ -n "$HTTP_CODE" ] || HTTP_CODE="000"
  if [ "$HTTP_CODE" = "200" ]; then
    break
  fi
  echo "    Deneme $attempt/10 başarısız (HTTP $HTTP_CODE), bekleniyor..."
  sleep 2
done

echo "==> HTTP Yanıt Kodu: $HTTP_CODE"
if [ "$HTTP_CODE" != "200" ]; then
  echo "HATA: Sağlık kontrolü başarısız (HTTP $HTTP_CODE). 'journalctl -u $WEB_UNIT -n 50' ile logları inceleyin." >&2
  exit 1
fi

echo "=================================================="
echo "  ✓ TEBRİKLER! Dağıtım başarıyla tamamlandı."
echo "=================================================="
