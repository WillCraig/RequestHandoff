#!/usr/bin/env bash
# Create every missing annotated vX.Y.Z tag for the first-parent commits of
# origin/main since the version baseline (scripts/version.ts --tag-plan).
#
# - Idempotent: a tag that already points at its commit is left alone.
# - Never moves a tag: a tag that exists on a DIFFERENT commit is reported and
#   the script exits 1 at the END, after every other missing tag was created.
# - Pushes only the missing tags, in one push. If that push loses a race with
#   another run that created the same tags at the same commits, the result is
#   re-checked and counts as success.
# - Never uses --force.
#
#   scripts/tag-backfill.sh                  create and push the missing tags
#   TAG_DRY_RUN=1 scripts/tag-backfill.sh    print what it would do, change nothing
#
# Needs full history (fetch-depth: 0), Bun, and a remote named origin.
set -euo pipefail
cd "$(dirname "$0")/.."

bun_bin="$(command -v bun || echo "$HOME/.bun/bin/bun")"
plan="$("$bun_bin" scripts/version.ts --tag-plan)"
if [ -z "$plan" ]; then
  echo "Empty tag plan." >&2
  exit 1
fi

remote_tags() {
  # "<tag> <commit>" for every remote tag; annotated tags are peeled.
  git ls-remote --tags origin | awk '{
    ref=$2; sub("refs/tags/","",ref)
    if (ref ~ /\^\{\}$/) { sub(/\^\{\}$/,"",ref); peeled[ref]=$1 } else { raw[ref]=$1 }
  } END { for (r in raw) print r, (r in peeled ? peeled[r] : raw[r]) }'
}

remote="$(remote_tags)"
missing=()
conflicts=()
total=0
while read -r sha tag; do
  [ -n "$sha" ] || continue
  total=$((total + 1))
  have="$(printf '%s\n' "$remote" | awk -v t="$tag" '$1==t {print $2}')"
  if [ -z "$have" ]; then
    missing+=("$sha $tag")
  elif [ "$have" != "$sha" ]; then
    conflicts+=("$tag is on ${have:0:12}, expected ${sha:0:12}")
  fi
done <<< "$plan"

echo "Tag plan: $total commits, ${#missing[@]} missing tags, ${#conflicts[@]} conflicts."

if [ "${TAG_DRY_RUN:-}" = "1" ]; then
  for entry in "${missing[@]}"; do echo "Would tag $entry"; done
else
  refs=()
  for entry in "${missing[@]}"; do
    sha="${entry%% *}"; tag="${entry#* }"
    # A re-used checkout can hold a local tag from a run whose push failed.
    git -c user.name="github-actions[bot]" -c user.email="41898282+github-actions[bot]@users.noreply.github.com" \
      tag -f -a "$tag" -m "$tag" "$sha" >/dev/null
    refs+=("refs/tags/$tag")
  done
  if [ "${#refs[@]}" -gt 0 ]; then
    if git push origin "${refs[@]}"; then
      echo "Pushed ${#refs[@]} tags."
    else
      echo "Push failed; re-checking whether another run created them." >&2
      remote="$(remote_tags)"
      for entry in "${missing[@]}"; do
        sha="${entry%% *}"; tag="${entry#* }"
        have="$(printf '%s\n' "$remote" | awk -v t="$tag" '$1==t {print $2}')"
        if [ "$have" != "$sha" ]; then
          echo "::error::Could not create tag $tag at $sha (remote has ${have:-nothing})." >&2
          exit 1
        fi
      done
      echo "All tags exist at the right commits after the race."
    fi
  fi
fi

if [ "${#conflicts[@]}" -gt 0 ]; then
  for c in "${conflicts[@]}"; do echo "::error::Tag conflict: $c. Refusing to move it." >&2; done
  exit 1
fi
