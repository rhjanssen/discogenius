#!/usr/bin/env bash
set -euo pipefail

TARGET_USER="${TARGET_USER:-node}"
TARGET_GROUP="${TARGET_GROUP:-node}"
PASSWD_FILE="${PASSWD_FILE:-/etc/passwd}"
GROUP_FILE="${GROUP_FILE:-/etc/group}"
HOME_DIR="${HOME_DIR:-/home/node}"

# The database does not have to live under /config. Keeping SQLite on a named
# volume rather than a Docker Desktop bind mount is what stops the host
# filesystem from breaking its locking guarantees, so every check below follows
# DB_PATH instead of assuming a location.
DB_PATH="${DB_PATH:-/config/discogenius.db}"
DB_DIR="$(dirname "$DB_PATH")"
export DB_PATH DB_DIR

CONFIG_WRITE_PROBE='
set -euo pipefail
db_path="${DB_PATH:-/config/discogenius.db}"
db_dir="$(dirname "$db_path")"
probe="$db_dir/.discogenius-write-check.$$"

for required in /config "$db_dir"; do
  if [[ ! -d "$required" ]]; then
    echo "[ENTRYPOINT] Missing $required mount." >&2
    exit 1
  fi

  if [[ ! -w "$required" ]]; then
    echo "[ENTRYPOINT] $required is not writable." >&2
    exit 1
  fi
done

if [[ -e "$db_path" && ! -w "$db_path" ]]; then
  echo "[ENTRYPOINT] $db_path is not writable." >&2
  exit 1
fi

for sidecar in "$db_path-wal" "$db_path-shm"; do
  if [[ -e "$sidecar" && ! -w "$sidecar" ]]; then
    echo "[ENTRYPOINT] $sidecar is not writable." >&2
    exit 1
  fi
done

: > "$probe"
rm -f "$probe"

for dir in /downloads /library; do
  if [[ ! -d "$dir" ]]; then
    echo "[ENTRYPOINT] Missing $dir mount." >&2
    exit 1
  fi

  if [[ ! -w "$dir" ]]; then
    echo "[ENTRYPOINT] $dir is not writable." >&2
    exit 1
  fi

  probe="$dir/.discogenius-write-check.$$"
  : > "$probe"
  rm -f "$probe"
done
'

ensure_dir() {
  local dir="$1"
  mkdir -p "$dir"
}

is_numeric_id() {
  [[ "$1" =~ ^[0-9]+$ ]]
}

lookup_uid() {
  local user="$1"
  awk -F: -v usr="$user" '
    $1 == usr { print $3; found = 1; exit }
    END { if (!found) exit 1 }
  ' "$PASSWD_FILE"
}

lookup_gid() {
  local group="$1"
  awk -F: -v grp="$group" '
    $1 == grp { print $3; found = 1; exit }
    END { if (!found) exit 1 }
  ' "$GROUP_FILE"
}

lookup_passwd_ids() {
  local user="$1"
  awk -F: -v usr="$user" '
    $1 == usr { print $3 ":" $4; found = 1; exit }
    END { if (!found) exit 1 }
  ' "$PASSWD_FILE"
}

rewrite_file_atomic() {
  local target="$1"
  local program="$2"
  shift 2

  local dir base tmp
  if [[ "$target" == */* ]]; then
    dir="${target%/*}"
    dir="${dir:-/}"
    base="${target##*/}"
  else
    dir="."
    base="$target"
  fi
  tmp="$(mktemp "$dir/.${base}.XXXXXX")"

  if ! awk -F: -v OFS=: "$@" "$program" "$target" > "$tmp"; then
    rm -f "$tmp"
    return 1
  fi

  if ! chmod 0644 "$tmp"; then
    rm -f "$tmp"
    return 1
  fi

  if ! mv -f "$tmp" "$target"; then
    rm -f "$tmp"
    return 1
  fi
}

configure_ids() {
  local desired_uid="${PUID:-}"
  local desired_gid="${PGID:-}"

  if [[ -n "$desired_uid" ]] && ! is_numeric_id "$desired_uid"; then
    echo "[ENTRYPOINT] Invalid PUID '$desired_uid'; expected a non-negative integer." >&2
    return 1
  fi

  if [[ -n "$desired_gid" ]] && ! is_numeric_id "$desired_gid"; then
    echo "[ENTRYPOINT] Invalid PGID '$desired_gid'; expected a non-negative integer." >&2
    return 1
  fi

  if [[ -z "$desired_uid" && -z "$desired_gid" ]]; then
    return 0
  fi

  local current_gid passwd_ids current_uid current_passwd_gid
  current_gid="$(lookup_gid "$TARGET_GROUP")"
  passwd_ids="$(lookup_passwd_ids "$TARGET_USER")"
  current_uid="${passwd_ids%%:*}"
  current_passwd_gid="${passwd_ids#*:}"

  local target_uid="${desired_uid:-$current_uid}"
  local target_gid="${desired_gid:-$current_gid}"
  local changed=0

  # Rewrite /etc/group and /etc/passwd atomically instead of calling
  # groupmod/usermod, which also copy up sparse /var/log/lastlog & faillog and
  # recursively walk /home/node on overlayfs/ZFS.
  if [[ -n "$desired_gid" && "$target_gid" != "$current_gid" ]]; then
    rewrite_file_atomic "$GROUP_FILE" \
      '$1 == grp { $3 = gid; found = 1 } { print } END { if (!found) exit 1 }' \
      -v grp="$TARGET_GROUP" -v gid="$target_gid"
    changed=1
  fi

  if [[ ( -n "$desired_uid" && "$target_uid" != "$current_uid" ) || ( -n "$desired_gid" && "$target_gid" != "$current_passwd_gid" ) ]]; then
    local passwd_gid_update=""
    if [[ -n "$desired_gid" && "$target_gid" != "$current_passwd_gid" ]]; then
      passwd_gid_update="$target_gid"
    fi
    rewrite_file_atomic "$PASSWD_FILE" \
      '$1 == usr { if (uid != "") $3 = uid; if (gid != "") $4 = gid; found = 1 } { print } END { if (!found) exit 1 }' \
      -v usr="$TARGET_USER" -v uid="$desired_uid" -v gid="$passwd_gid_update"
    changed=1
  fi

  if [[ "$changed" -eq 1 && -d "$HOME_DIR" ]]; then
    chown "$target_uid:$target_gid" "$HOME_DIR" 2>/dev/null || true
  fi
}

normalize_tree() {
  local dir="$1"
  local want_uid="$2"
  local want_gid="$3"
  local pre_owner want_owner

  pre_owner="$(stat -c '%u:%g' "$dir" 2>/dev/null || echo '-1:-1')"
  want_owner="${want_uid}:${want_gid}"

  if [[ "$pre_owner" == "$want_owner" ]]; then
    chown "$want_owner" "$dir" 2>/dev/null || true
    chmod u+rwX,g+rwX "$dir" 2>/dev/null || true
    return 0
  fi

  # Skip recursive chown/chmod when the root itself rejects ownership changes
  # (e.g. root-squash/ACL mounts) instead of failing over every file inside.
  if ! chown "$want_owner" "$dir" 2>/dev/null; then
    echo "[ENTRYPOINT] Warning: cannot change ownership of $dir; skipping recursive normalization." >&2
    return 0
  fi

  if ! chmod u+rwX,g+rwX "$dir" 2>/dev/null; then
    echo "[ENTRYPOINT] Warning: failed to normalize mode bits for $dir." >&2
  fi
  if ! chown -R "$want_owner" "$dir"; then
    echo "[ENTRYPOINT] Warning: failed to normalize ownership for $dir." >&2
  fi
  if ! chmod -R u+rwX,g+rwX "$dir"; then
    echo "[ENTRYPOINT] Warning: failed to normalize mode bits for $dir." >&2
  fi
}

# With only the folders below it mounted, /library itself is a new, root-owned
# volume in every new container. Its owner says nothing about the music, so each
# folder is judged on its own.
normalize_library() {
  local library="$1"
  local want_uid="$2"
  local want_gid="$3"
  local subdirs=("$library/stereo-music/" "$library/spatial-music/" "$library/music-videos/")
  local subdir

  # Other folders are only taken over together with a library of another owner.
  if [[ "$(stat -c '%u:%g' "$library" 2>/dev/null)" != "$want_uid:$want_gid" ]]; then
    subdirs=("$library"/*/)
  fi
  chown "$want_uid:$want_gid" "$library" 2>/dev/null || true
  chmod u+rwX,g+rwX "$library" 2>/dev/null || true
  for subdir in "${subdirs[@]}"; do
    [[ -d "$subdir" ]] || continue
    normalize_tree "${subdir%/}" "$want_uid" "$want_gid"
  done
}

prepare_writable_dirs() {
  local want_uid want_gid
  want_uid="$(lookup_uid "$TARGET_USER")"
  want_gid="$(lookup_gid "$TARGET_GROUP")"

  # Recursive chown/chmod over /downloads and /library is O(files) and becomes
  # pathologically slow on large libraries, blocking startup every boot. Create
  # the managed roots first without shallow-chowning them so normalize_tree
  # sees each root's real pre-chown owner.
  local root
  for root in /config "$DB_DIR" /downloads /library/stereo-music /library/spatial-music /library/music-videos; do
    ensure_dir "$root"
  done

  normalize_tree /config "$want_uid" "$want_gid"
  if [[ "$DB_DIR" != "/config" ]]; then
    normalize_tree "$DB_DIR" "$want_uid" "$want_gid"
  fi
  normalize_tree /downloads "$want_uid" "$want_gid"
  normalize_library /library "$want_uid" "$want_gid"
}

print_config_diagnostics() {
  echo "[ENTRYPOINT] Runtime user: $(id -u):$(id -g)" >&2
  ls -ld /config >&2 || true
  ls -ld "$DB_DIR" >&2 || true
  ls -ld /downloads >&2 || true
  ls -ld /library >&2 || true
  ls -l "$DB_PATH"* >&2 || true
}

verify_target_config_writable() {
  gosu "$TARGET_USER:$TARGET_GROUP" bash -lc "$CONFIG_WRITE_PROBE"
}

verify_current_config_writable() {
  bash -lc "$CONFIG_WRITE_PROBE"
}

fail_with_config_help() {
  local mode="$1"

  echo "[ENTRYPOINT] Discogenius requires writable /config, $DB_DIR, /downloads, and /library directories for settings, SQLite, downloads, imports, and organized media." >&2
  if [[ "$mode" == "root-managed" ]]; then
    echo "[ENTRYPOINT] If you are using TrueNAS, leave Custom User unset when relying on PUID/PGID so the entrypoint can normalize ownership." >&2
  else
    echo "[ENTRYPOINT] If you are using a Custom User on TrueNAS, make sure the /config dataset is writable by that exact UID/GID." >&2
  fi

  print_config_diagnostics
}

main() {
  umask 0002

  if [[ "$(id -u)" == "0" ]]; then
    configure_ids
    prepare_writable_dirs

    if ! verify_target_config_writable; then
      fail_with_config_help "root-managed"
      gosu "$TARGET_USER:$TARGET_GROUP" sh -lc 'id; ls -ld /config "$DB_DIR"; ls -l "$DB_PATH"* 2>/dev/null || true' >&2 || true
      exit 70
    fi

    exec gosu "$TARGET_USER:$TARGET_GROUP" "$@"
  fi

  if ! verify_current_config_writable; then
    fail_with_config_help "current-user"
    exit 70
  fi

  exec "$@"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
