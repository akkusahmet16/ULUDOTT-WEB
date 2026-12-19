#!/usr/bin/env bash
set -euo pipefail
umask 077

# TODO: sağlayıcı onayı bekliyor
# BACKUP_TARGET: operatörün hazırladığı, özel ve POSIX uyumlu hedef dizin/mount.
# Bu betik sağlayıcı seçmez, uzak bağlantı/upload veya hedef oluşturma yapmaz.
: "${BACKUP_TARGET:?BACKUP_TARGET mutlak hedef dizini gerekli}"
: "${BACKUP_RETENTION_DAYS:?Onaylanmış BACKUP_RETENTION_DAYS gerekli}"
[[ "$BACKUP_TARGET" == /* && -d "$BACKUP_TARGET" ]] || { echo 'Hedef mutlak, mevcut dizin olmalı.' >&2; exit 1; }
[[ "$BACKUP_RETENTION_DAYS" =~ ^[1-9][0-9]{0,3}$ ]] || { echo 'Saklama süresi 1–9999 tam gün olmalı.' >&2; exit 1; }
[[ -n "${PGSERVICE:-}" || -n "${PGDATABASE:-}" ]] || { echo 'PGSERVICE veya açık PGDATABASE gerekli.' >&2; exit 1; }
[[ "${PGDATABASE:-}" != *://* ]] || { echo 'PGDATABASE yalnızca DB adı olmalı; URI kullanmayın.' >&2; exit 1; }
if [[ -n "${AGE_RECIPIENT:-}" && -n "${BACKUP_GPG_RECIPIENT:-}" ]]; then
  echo 'AGE_RECIPIENT ve BACKUP_GPG_RECIPIENT aynı anda ayarlanamaz; yalnızca birini seçin.' >&2
  exit 1
fi

for command in pg_dump pg_restore sha256sum find date mktemp flock; do
  command -v "$command" >/dev/null || { echo "Eksik araç: $command" >&2; exit 1; }
done
if [[ -n "${AGE_RECIPIENT:-}" ]]; then
  command -v age >/dev/null || { echo 'Eksik araç: age' >&2; exit 1; }
elif [[ -n "${BACKUP_GPG_RECIPIENT:-}" ]]; then
  command -v gpg >/dev/null || { echo 'Eksik araç: gpg' >&2; exit 1; }
fi

target=$(cd -- "$BACKUP_TARGET" && pwd -P)
[[ "$target" != / && -w "$target" ]] || { echo 'Kök dizin hedef olamaz; hedef yazılabilir olmalı.' >&2; exit 1; }

# Bağlı olmayan yerel diske sessizce yazılmasını önle.
if [[ "${BACKUP_ALLOW_NON_MOUNT:-0}" != "1" ]]; then
  command -v mountpoint >/dev/null || { echo 'Eksik araç: mountpoint (veya test için BACKUP_ALLOW_NON_MOUNT=1).' >&2; exit 1; }
  mountpoint -q "$target" || { echo "BACKUP_TARGET aktif bir mount noktası değil: $target" >&2; exit 1; }
fi

# Yedek dosya adını ve budama desenini ortam + veritabanı kimliğine göre sınırla.
sanitize_label() {
  local raw="$1"
  local cleaned
  cleaned=$(printf '%s' "$raw" | tr -c 'A-Za-z0-9-' '-' | sed -E 's/-+/-/g; s/^-//; s/-$//')
  printf '%s' "$cleaned"
}
env_label=$(sanitize_label "${BACKUP_ENV:-${NODE_ENV:-default}}")
db_label=$(sanitize_label "${PGDATABASE:-${PGSERVICE:-default}}")
[[ -n "$env_label" && -n "$db_label" ]] || { echo 'BACKUP_ENV ve DB/service etiketi boş olamaz.' >&2; exit 1; }
[[ "$env_label" =~ ^[A-Za-z0-9-]+$ && "$db_label" =~ ^[A-Za-z0-9-]+$ ]] || { echo 'Geçersiz ortam veya DB etiketi.' >&2; exit 1; }

# Aynı ortam+DB için eşzamanlı dump/retention çalışması yapılmaz.
exec 9>"$target/.uludott-pg-backup-${env_label}-${db_label}.lock"
flock -n 9 || { echo "Bu hedefte (${env_label}/${db_label}) başka yedekleme çalışıyor." >&2; exit 1; }
export PGCONNECT_TIMEOUT="${PGCONNECT_TIMEOUT:-10}"

raw_temporary=$(mktemp "$target/.uludott-pg-raw-XXXXXX")
temporary=''
checksum_temporary=''
retention_list=''
cleanup() {
  [[ -z "$raw_temporary" ]] || rm -f -- "$raw_temporary"
  [[ -z "$temporary" ]] || rm -f -- "$temporary"
  [[ -z "$checksum_temporary" ]] || rm -f -- "$checksum_temporary"
  [[ -z "$retention_list" ]] || rm -f -- "$retention_list"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

stamp=$(date -u +%Y%m%dT%H%M%SZ)
rand="${raw_temporary##*-}"
env_tag="${#env_label}_${env_label}"
db_tag="${#db_label}_${db_label}"
prefix="uludott-pg-${env_tag}--${db_tag}"
ext=".dump"
if [[ -n "${AGE_RECIPIENT:-}" ]]; then
  ext=".dump.age"
elif [[ -n "${BACKUP_GPG_RECIPIENT:-}" ]]; then
  ext=".dump.gpg"
fi
filename="${prefix}-${stamp}-${rand}${ext}"
archive="$target/$filename"

# Parola argv/log'a konmaz; libpq PGSERVICE/PGPASSFILE veya .pgpass kullanır.
pg_dump -Fc --no-password --lock-wait-timeout=10s --file="$raw_temporary"
[[ -s "$raw_temporary" ]] || { echo 'Dump boş; mevcut yedekler korunuyor.' >&2; exit 1; }
pg_restore --list "$raw_temporary" >/dev/null

if [[ -n "${AGE_RECIPIENT:-}" ]]; then
  temporary=$(mktemp "$target/.uludott-pg-enc-XXXXXX")
  age --recipient "$AGE_RECIPIENT" --output "$temporary" "$raw_temporary"
  [[ -s "$temporary" ]] || { echo 'age şifrelemesi boş çıktı üretti.' >&2; exit 1; }
  rm -f -- "$raw_temporary"
  raw_temporary=''
elif [[ -n "${BACKUP_GPG_RECIPIENT:-}" ]]; then
  temporary=$(mktemp "$target/.uludott-pg-enc-XXXXXX")
  gpg --batch --yes --trust-model always --encrypt --recipient "$BACKUP_GPG_RECIPIENT" --output "$temporary" "$raw_temporary"
  [[ -s "$temporary" ]] || { echo 'gpg şifrelemesi boş çıktı üretti.' >&2; exit 1; }
  rm -f -- "$raw_temporary"
  raw_temporary=''
else
  echo 'Uyarı: AGE_RECIPIENT veya BACKUP_GPG_RECIPIENT tanımlı değil; arşiv şifrelenmeden yazılıyor.' >&2
  temporary="$raw_temporary"
  raw_temporary=''
fi

# Aynı dosya sistemi içinde atomik taşıma; var olan arşivi üzerine yazma.
mv -nT -- "$temporary" "$archive"
[[ ! -e "$temporary" ]] || { echo 'Arşiv adı çakıştı.' >&2; exit 1; }
temporary=''

checksum_temporary=$(mktemp "$target/.uludott-sha256-XXXXXX")
(cd -- "$target" && sha256sum -- "$filename") >"$checksum_temporary"
mv -nT -- "$checksum_temporary" "$archive.sha256"
[[ ! -e "$checksum_temporary" ]] || { echo 'Checksum adı çakıştı.' >&2; exit 1; }
checksum_temporary=''
(cd -- "$target" && sha256sum --check --status "$filename.sha256")

# Yalnızca başarılı yeni dump+SHA sonrasında, bu ortam+DB+uzantı desenindeki
# eski normal dosya çiftleri temizlenir. Başka DB/ortam/dizin veya symlink silinmez.
pruned=0
ext_regex="${ext//./\\.}"
retention_regex="^uludott-pg-${env_tag}--${db_tag}-[0-9]{8}T[0-9]{6}Z-[a-zA-Z0-9]{6}${ext_regex}$"
retention_list=$(mktemp "$target/.uludott-retention-XXXXXX")
find "$target" -mindepth 1 -maxdepth 1 -type f -name "${prefix}-*${ext}" -mtime "+$BACKUP_RETENTION_DAYS" -print0 >"$retention_list"
while IFS= read -r -d '' candidate; do
  basename=${candidate##*/}
  [[ "$basename" =~ $retention_regex ]] || continue
  [[ "$candidate" != "$archive" && -f "$candidate.sha256" && ! -L "$candidate.sha256" ]] || continue
  rm -- "$candidate.sha256" "$candidate"
  pruned=$((pruned + 1))
done <"$retention_list"
printf 'Yedek ve SHA256 doğrulandı: %s; süresi dolan çift: %s\n' "$filename" "$pruned"
