#!/usr/bin/env bash
# Uploads release assets under temporary names, verifies size and SHA-256 through the API,
# and swaps them into place only after every file in the call is completely uploaded.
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
cleanup() {
  rm -rf "$tmp_dir"
  if [ "${#uploaded_tmp_ids[@]}" -gt 0 ]; then
    local tid
    for tid in "${uploaded_tmp_ids[@]}"; do
      [ -n "$tid" ] || continue
      gh api -X DELETE "repos/$repo/releases/assets/$tid" >/dev/null 2>&1 || true
    done
  fi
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

release_json=$(gh api "repos/$repo/releases/tags/$tag")
release_id=$(printf '%s' "$release_json" | node -e 'const d = JSON.parse(require("fs").readFileSync(0, "utf8")); console.log(d.id ?? "");')
if [ -z "$release_id" ]; then
  echo "release-upload: could not resolve release id for tag $tag" >&2
  exit 1
fi

existing_lines=$(printf '%s' "$release_json" | json_assets)

# Clean leftover temporary assets from earlier failed runs for the target asset names.
if [ -n "$existing_lines" ]; then
  while IFS=$'\t' read -r aid aname _asize _astate _adigest; do
    [ -n "$aid" ] || continue
    for f in "${files[@]}"; do
      base=$(basename "$f")
      case "$aname" in
        "$base".tmp-*)
          echo "release-upload: removing leftover temp asset $aname ($aid)" >&2
          gh api -X DELETE "repos/$repo/releases/assets/$aid" >/dev/null 2>&1 || true
          ;;
      esac
    done
  done <<< "$existing_lines"
fi

# Refresh asset list after cleanup.
assets_json=$(gh api "repos/$repo/releases/$release_id/assets?per_page=100")
existing_lines=$(printf '%s' "$assets_json" | json_assets)

run_tag="${GITHUB_RUN_ID:-$$}-${GITHUB_RUN_ATTEMPT:-0}-$$"
staged_bases=()
staged_tmp_names=()
staged_tmp_ids=()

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
      # Verify the uploaded temporary asset via the API.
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
        gh api -X DELETE "repos/$repo/releases/assets/$cid" >/dev/null 2>&1 || true
      else
        echo "release-upload: uploaded asset $tmp_name missing from API" >&2
      fi
    else
      out=$(cat "$err_file")
      echo "release-upload: attempt $attempt/$max_attempts failed for $base: $out" >&2
      # Remove any partial temp asset left by the failed upload.
      cur_json=$(gh api "repos/$repo/releases/$release_id/assets?per_page=100" 2>/dev/null || echo '[]')
      partial_id=$(printf '%s' "$cur_json" | json_assets | awk -F'\t' -v n="$tmp_name" '$2 == n { print $1; exit }')
      if [ -n "$partial_id" ]; then
        gh api -X DELETE "repos/$repo/releases/assets/$partial_id" >/dev/null 2>&1 || true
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

  staged_bases+=("$base")
  staged_tmp_names+=("$tmp_name")
  staged_tmp_ids+=("$uploaded_id")
  uploaded_tmp_ids+=("$uploaded_id")
done

# All files uploaded and verified: swap each into its final name.
swapped_count=0
for i in "${!staged_bases[@]}"; do
  base=${staged_bases[$i]}
  tid=${staged_tmp_ids[$i]}
  old_id=$(printf '%s\n' "$existing_lines" | awk -F'\t' -v n="$base" '$2 == n { print $1; exit }')

  if [ -n "$old_id" ]; then
    attempt=1
    while ! gh api -X DELETE "repos/$repo/releases/assets/$old_id"; do
      if [ "$attempt" -ge "$max_attempts" ]; then
        echo "release-upload: failed to delete old asset $base ($old_id)" >&2
        exit 1
      fi
      sleep_for=$((retry_delay * attempt))
      [ "$sleep_for" -gt 0 ] && sleep "$sleep_for"
      attempt=$((attempt + 1))
    done
  fi

  attempt=1
  while ! gh api -X PATCH "repos/$repo/releases/assets/$tid" -f name="$base" >/dev/null; do
    if [ "$attempt" -ge "$max_attempts" ]; then
      echo "release-upload: failed to rename temp asset $tid to $base" >&2
      exit 1
    fi
    sleep_for=$((retry_delay * attempt))
    [ "$sleep_for" -gt 0 ] && sleep "$sleep_for"
    attempt=$((attempt + 1))
  done
  uploaded_tmp_ids[$i]=""
  swapped_count=$((swapped_count + 1))
done

# All swaps succeeded; do not delete renamed assets in EXIT trap.
uploaded_tmp_ids=()
echo "release-upload: published ${swapped_count} asset(s) to $tag"
