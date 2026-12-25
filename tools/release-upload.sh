#!/usr/bin/env bash
# Uploads release assets under temporary names, verifies size and SHA-256 through the API,
# and swaps them into place using backup renames so a complete copy stays in the release.
set -euo pipefail

if [ "$#" -lt 2 ]; then
  echo "usage: release-upload.sh TAG FILE [FILE...]" >&2
  exit 2
fi

tag=$1
shift
files=("$@")

max_attempts=${UPLOAD_MAX_ATTEMPTS:-4}
retry_delay=${UPLOAD_RETRY_DELAY:-3}
repo=${GH_REPO:-}
if [ -z "$repo" ]; then
  repo=$(gh repo view --json nameWithOwner --jq .nameWithOwner)
fi

tmp_dir=$(mktemp -d)
uploaded_tmp_ids=()
in_swap=0
rollback_clean=1
cleanup() {
  if [ "$in_swap" != 1 ] || [ "$rollback_clean" = 1 ]; then
    if [ "${#uploaded_tmp_ids[@]}" -gt 0 ]; then
      local tid
      for tid in "${uploaded_tmp_ids[@]}"; do
        [ -n "$tid" ] || continue
        gh api -X DELETE "repos/$repo/releases/assets/$tid" >/dev/null 2>&1 || true
      done
    fi
  fi
  rm -rf "$tmp_dir"
}
trap cleanup EXIT

for f in "${files[@]}"; do
  if [ ! -f "$f" ]; then
    echo "release-upload: missing file: $f" >&2
    exit 2
  fi
done

json_assets() {
  node -e '
    const fs = require("fs");
    const data = JSON.parse(fs.readFileSync(0, "utf8"));
    const list = Array.isArray(data) ? data : (data.assets || []);
    for (const a of list) {
      console.log([a.id, a.name, a.size, a.state || "", a.digest || ""].join("\t"));
    }
  '
}

sha256_of() {
  node -e '
    const fs = require("fs");
    const crypto = require("crypto");
    const h = crypto.createHash("sha256");
    h.update(fs.readFileSync(process.argv[1]));
    console.log(h.digest("hex"));
  ' "$1"
}

size_of() {
  node -e 'console.log(require("fs").statSync(process.argv[1]).size)' "$1"
}

is_permanent_error() {
  local out=$1
  if printf '%s' "$out" | grep -qE 'HTTP (400|401|403|404|405|409|410|411|413|414|415|422)\b'; then
    return 0
  fi
  return 1
}

refresh_assets() {
  local json
  json=$(gh api "repos/$repo/releases/$release_id/assets?per_page=100")
  existing_lines=$(printf '%s' "$json" | json_assets)
}

asset_name_of() {
  local id=$1
  local json
  json=$(gh api "repos/$repo/releases/$release_id/assets?per_page=100" 2>/dev/null || echo '[]')
  printf '%s' "$json" | json_assets | awk -F'\t' -v id="$id" '$1 == id { print $2; exit }'
}

delete_asset() {
  local aid=$1
  local attempt=1
  local err_file="$tmp_dir/del-${aid}.err"
  while [ "$attempt" -le "$max_attempts" ]; do
    if gh api -X DELETE "repos/$repo/releases/assets/$aid" >"$err_file" 2>&1; then
      return 0
    fi
    local out
    out=$(cat "$err_file")
    if printf '%s' "$out" | grep -qE 'HTTP 404\b'; then
      return 0
    fi
    if is_permanent_error "$out"; then
      echo "release-upload: permanent error deleting asset $aid: $out" >&2
      return 1
    fi
    if [ "$attempt" -lt "$max_attempts" ]; then
      local sleep_for=$((retry_delay * attempt))
      [ "$sleep_for" -gt 0 ] && sleep "$sleep_for"
    fi
    attempt=$((attempt + 1))
  done
  echo "release-upload: failed to delete asset $aid after $max_attempts attempts" >&2
  return 1
}

patch_asset_name() {
  local aid=$1
  local want_name=$2
  local attempt=1
  local err_file="$tmp_dir/patch-${aid}.err"
  while [ "$attempt" -le "$max_attempts" ]; do
    if gh api -X PATCH "repos/$repo/releases/assets/$aid" -f name="$want_name" >/dev/null 2>"$err_file"; then
      return 0
    fi
    local out cur_name
    out=$(cat "$err_file")
    cur_name=$(asset_name_of "$aid")
    if [ "$cur_name" = "$want_name" ]; then
      return 0
    fi
    if is_permanent_error "$out"; then
      echo "release-upload: permanent error renaming asset $aid to $want_name: $out" >&2
      return 1
    fi
    if [ "$attempt" -lt "$max_attempts" ]; then
      local sleep_for=$((retry_delay * attempt))
      [ "$sleep_for" -gt 0 ] && sleep "$sleep_for"
    fi
    attempt=$((attempt + 1))
  done
  echo "release-upload: failed to rename asset $aid to $want_name after $max_attempts attempts" >&2
  return 1
}

release_json=$(gh api "repos/$repo/releases/tags/$tag")
release_id=$(printf '%s' "$release_json" | node -e 'const d = JSON.parse(require("fs").readFileSync(0, "utf8")); console.log(d.id ?? "");')
if [ -z "$release_id" ]; then
  echo "release-upload: could not resolve release id for tag $tag" >&2
  exit 1
fi

existing_lines=$(printf '%s' "$release_json" | json_assets)

# Recover any target whose final name is missing before cleaning leftovers.
recovered=0
for f in "${files[@]}"; do
  base=$(basename "$f")
  final_id=$(printf '%s\n' "$existing_lines" | awk -F'\t' -v n="$base" '$2 == n { print $1; exit }')
  [ -z "$final_id" ] || continue

  bak_id=""
  tmp_id=""
  if [ -n "$existing_lines" ]; then
    while IFS=$'\t' read -r aid aname _asize astate _adigest; do
      [ -n "$aid" ] || continue
      case "$aname" in
        "$base".bak-*)
          bak_id="$aid"
          ;;
        "$base".tmp-*)
          if [ -z "$astate" ] || [ "$astate" = "uploaded" ]; then
            tmp_id="$aid"
          fi
          ;;
      esac
    done <<< "$existing_lines"
  fi

  restore_id=${bak_id:-$tmp_id}
  if [ -n "$restore_id" ]; then
    echo "release-upload: restoring missing $base from asset $restore_id" >&2
    patch_asset_name "$restore_id" "$base"
    recovered=1
  fi
done

if [ "$recovered" = 1 ]; then
  refresh_assets
fi

# Clean leftover temp and backup assets from earlier failed runs for the target asset names.
if [ -n "$existing_lines" ]; then
  while IFS=$'\t' read -r aid aname _asize astate _adigest; do
    [ -n "$aid" ] || continue
    for f in "${files[@]}"; do
      base=$(basename "$f")
      case "$aname" in
        "$base".tmp-*)
          final_id=$(printf '%s\n' "$existing_lines" | awk -F'\t' -v n="$base" '$2 == n { print $1; exit }')
          if [ -n "$final_id" ] || { [ -n "$astate" ] && [ "$astate" != "uploaded" ]; }; then
            echo "release-upload: removing leftover temp asset $aname ($aid)" >&2
            delete_asset "$aid" || true
          fi
          ;;
        "$base".bak-*)
          final_id=$(printf '%s\n' "$existing_lines" | awk -F'\t' -v n="$base" '$2 == n { print $1; exit }')
          if [ -n "$final_id" ]; then
            echo "release-upload: removing leftover backup asset $aname ($aid)" >&2
            delete_asset "$aid" || true
          fi
          ;;
      esac
    done
  done <<< "$existing_lines"
fi

# Refresh asset list after cleanup.
refresh_assets

run_tag="${GITHUB_RUN_ID:-$$}-${GITHUB_RUN_ATTEMPT:-0}-$$"
staged_bases=()
staged_tmp_names=()
staged_tmp_ids=()
old_ids=()

for f in "${files[@]}"; do
  base=$(basename "$f")
  want_size=$(size_of "$f")
  want_sha=$(sha256_of "$f")
  want_digest="sha256:$want_sha"
  uploaded_id=""

  attempt=1
  while [ "$attempt" -le "$max_attempts" ]; do
    tmp_name="${base}.tmp-${run_tag}-${attempt}"
    tmp_path="$tmp_dir/$tmp_name"
    cp -f "$f" "$tmp_path"

    err_file="$tmp_dir/upload-err-$attempt.log"
    if gh release upload "$tag" "$tmp_path" >"$err_file" 2>&1; then
      cur_json=$(gh api "repos/$repo/releases/$release_id/assets?per_page=100")
      cur_line=$(printf '%s' "$cur_json" | json_assets | awk -F'\t' -v n="$tmp_name" '$2 == n { print; exit }')
      if [ -n "$cur_line" ]; then
        IFS=$'\t' read -r cid _cname csize cstate cdigest <<< "$cur_line"
        ok=1
        if [ "$csize" != "$want_size" ]; then
          echo "release-upload: size mismatch for $tmp_name: got $csize want $want_size" >&2
          ok=0
        fi
        if [ -n "$cstate" ] && [ "$cstate" != "uploaded" ]; then
          echo "release-upload: asset $tmp_name in state '$cstate'" >&2
          ok=0
        fi
        if [ -n "$cdigest" ] && [ "$cdigest" != "$want_digest" ]; then
          echo "release-upload: digest mismatch for $tmp_name: got $cdigest want $want_digest" >&2
          ok=0
        fi
        if [ "$ok" = 1 ]; then
          uploaded_id="$cid"
          rm -f "$tmp_path"
          break
        fi
        delete_asset "$cid" >/dev/null 2>&1 || true
      else
        echo "release-upload: uploaded asset $tmp_name missing from API" >&2
      fi
    else
      out=$(cat "$err_file")
      echo "release-upload: attempt $attempt/$max_attempts failed for $base: $out" >&2
      cur_json=$(gh api "repos/$repo/releases/$release_id/assets?per_page=100" 2>/dev/null || echo '[]')
      partial_id=$(printf '%s' "$cur_json" | json_assets | awk -F'\t' -v n="$tmp_name" '$2 == n { print $1; exit }')
      if [ -n "$partial_id" ]; then
        delete_asset "$partial_id" >/dev/null 2>&1 || true
      fi
      if is_permanent_error "$out"; then
        echo "release-upload: permanent error uploading $base; aborting" >&2
        exit 1
      fi
    fi

    rm -f "$tmp_path"
    if [ "$attempt" -lt "$max_attempts" ]; then
      sleep_for=$((retry_delay * attempt))
      [ "$sleep_for" -gt 0 ] && sleep "$sleep_for"
    fi
    attempt=$((attempt + 1))
  done

  if [ -z "$uploaded_id" ]; then
    echo "release-upload: failed to upload $base after $max_attempts attempts" >&2
    exit 1
  fi

  old_id=$(printf '%s\n' "$existing_lines" | awk -F'\t' -v n="$base" '$2 == n { print $1; exit }')
  staged_bases+=("$base")
  staged_tmp_names+=("$tmp_name")
  staged_tmp_ids+=("$uploaded_id")
  uploaded_tmp_ids+=("$uploaded_id")
  old_ids+=("$old_id")
done

# Swap: back up all old assets, promote all new assets, then delete backups.
backed_up=()
promoted=()
for i in "${!staged_bases[@]}"; do
  backed_up+=(0)
  promoted+=(0)
done

rollback_swap() {
  local ok=1
  local j
  for j in "${!staged_bases[@]}"; do
    if [ "${promoted[$j]}" = 1 ]; then
      if patch_asset_name "${staged_tmp_ids[$j]}" "${staged_tmp_names[$j]}"; then
        promoted[$j]=0
        uploaded_tmp_ids[$j]="${staged_tmp_ids[$j]}"
      else
        echo "release-upload: rollback could not un-promote ${staged_bases[$j]} (${staged_tmp_ids[$j]})" >&2
        ok=0
      fi
    fi
  done
  for j in "${!staged_bases[@]}"; do
    if [ "${backed_up[$j]}" = 1 ] && [ "${promoted[$j]}" = 0 ]; then
      if patch_asset_name "${old_ids[$j]}" "${staged_bases[$j]}"; then
        backed_up[$j]=0
      else
        echo "release-upload: rollback could not restore ${staged_bases[$j]} from backup (${old_ids[$j]})" >&2
        ok=0
      fi
    fi
  done
  if [ "$ok" = 1 ]; then
    rollback_clean=1
  else
    rollback_clean=0
  fi
}

in_swap=1
rollback_clean=0

for i in "${!staged_bases[@]}"; do
  old_id=${old_ids[$i]}
  [ -n "$old_id" ] || continue
  bak_name="${staged_bases[$i]}.bak-${run_tag}"
  if patch_asset_name "$old_id" "$bak_name"; then
    backed_up[$i]=1
  else
    echo "release-upload: failed to back up ${staged_bases[$i]} ($old_id); rolling back" >&2
    rollback_swap
    exit 1
  fi
done

for i in "${!staged_bases[@]}"; do
  base=${staged_bases[$i]}
  tid=${staged_tmp_ids[$i]}
  if patch_asset_name "$tid" "$base"; then
    promoted[$i]=1
    uploaded_tmp_ids[$i]=""
  else
    echo "release-upload: failed to promote $tid to $base; rolling back" >&2
    rollback_swap
    exit 1
  fi
done

# All new assets are live under their final names; never delete them in EXIT trap.
uploaded_tmp_ids=()
in_swap=0
rollback_clean=1

for i in "${!staged_bases[@]}"; do
  old_id=${old_ids[$i]}
  [ -n "$old_id" ] || continue
  if ! delete_asset "$old_id"; then
    echo "release-upload: warning: failed to remove backup asset ${staged_bases[$i]} ($old_id)" >&2
    exit 1
  fi
done

echo "release-upload: published ${#staged_bases[@]} asset(s) to $tag"
