#!/usr/bin/env bash
set -euo pipefail

: "${IMAGE:?}" "${IMAGE_DIGEST:?}" "${GITHUB_SHA:?}" "${GH_TOKEN:?}"

semver='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*))?$'
automated_tag='^Imagen GHCR: (sha256:[0-9a-f]{64})$'
version=''
digest="$IMAGE_DIGEST"

if [[ ! "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  printf 'Digest de imagen invalido: %s\n' "$digest" >&2
  exit 1
fi

# Reutilizar la version y el digest guardados si se reintenta este commit.
commit_tags="$(git tag --list 'v*' --points-at "$GITHUB_SHA" --sort=-version:refname)"
while IFS= read -r tag; do
  if [[ "$tag" =~ $semver ]]; then
    subject="$(git for-each-ref --format='%(contents:subject)' "refs/tags/$tag")"
    if [[ "$subject" =~ $automated_tag ]]; then
      version="$tag"
      digest="${BASH_REMATCH[1]}"
      break
    fi
  fi
done <<< "$commit_tags"

if [[ -z "$version" ]]; then
  version='v0.1.1'
  tags="$(git tag --list 'v*' --sort=-version:refname)"
  while IFS= read -r tag; do
    if [[ "$tag" =~ $semver ]]; then
      major="${BASH_REMATCH[1]}"
      minor="${BASH_REMATCH[2]}"
      patch="${BASH_REMATCH[4]:-0}"
      version="v$major.$minor.$((patch + 1))"
      break
    fi
  done <<< "$tags"

  # Reservar la version antes de etiquetar GHCR para poder completar un intento parcial.
  git -c user.name='github-actions[bot]' \
    -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
    tag -a "$version" -m "Imagen GHCR: $digest" "$GITHUB_SHA"
  git push origin "refs/tags/$version"
fi

tagged_image="$IMAGE:$version"
image_by_digest="$IMAGE@$digest"
digest_format='{{.Manifest.Digest}}'

if ! published_digest="$(docker buildx imagetools inspect --format "$digest_format" "$tagged_image" 2>&1)"; then
  case "$published_digest" in
    *'not found'*|*'manifest unknown'*|*'MANIFEST_UNKNOWN'*)
      docker buildx imagetools create --prefer-index=false --tag "$tagged_image" "$image_by_digest"
      published_digest="$(docker buildx imagetools inspect --format "$digest_format" "$tagged_image")"
      ;;
    *)
      printf '%s\n' "$published_digest" >&2
      exit 1
      ;;
  esac
fi

if [[ "$published_digest" != "$digest" ]]; then
  printf 'El tag %s apunta a %s; se esperaba %s.\n' "$tagged_image" "$published_digest" "$digest" >&2
  exit 1
fi

if draft="$(gh release view "$version" --json isDraft --jq .isDraft)"; then
  if [[ "$draft" == true ]]; then
    gh release edit "$version" --draft=false
  fi
else
  notes="$(printf 'Imagen Docker: %s\n\nDigest: %s\n\nEjecucion de CI: %s/%s/actions/runs/%s\n' \
    "$tagged_image" "$image_by_digest" "$GITHUB_SERVER_URL" "$GITHUB_REPOSITORY" "$GITHUB_RUN_ID")"
  gh release create "$version" --verify-tag --title "$version" --generate-notes --notes "$notes"
fi
