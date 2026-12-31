# shellcheck shell=bash
# Sourced after sdlc-target.sh. All target files are data, never shell input.

SPEC_OWNER=''
CONSTITUTION=''

spec_tree() { # REPOSITORY COMMIT OUT
  api_get "repos/$1/git/trees/$2?recursive=1" "$SDLC_WORK/tree.json" ||
    abort "Cannot read the tree of $1 at $2: $API_ERROR"
  jq -e 'select(.truncated == false and (.sha | test("^[0-9a-f]{40}$"))) |
    {sha, files: (.tree | map({key: .path, value: .}) | from_entries)}' "$SDLC_WORK/tree.json" >"$3" ||
    abort "Incomplete tree for $1 at $2"
}

spec_add() { # TARGET_PATH LOCAL_FILE
  if needs_change "Install $1 in the spec setup pull request"; then
    jq -cn --arg path "$1" --rawfile content "$2" \
      '{path: $path, mode: "100644", type: "blob", content: $content}' >>"$SDLC_WORK/spec-changes"
  fi
}

spec_owners() { # BASE
  local owners current=$SDLC_WORK/owners pattern
  owners=$(jq -r '.files as $f | [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"] |
    map(select($f[.] != null)) | first // ".github/CODEOWNERS"' "$SDLC_WORK/target-tree")
  : >"$current"
  if jq -e --arg path "$owners" '.files[$path]' "$SDLC_WORK/target-tree" >/dev/null; then
    jq -e --arg path "$owners" '.files[$path] | .mode == "100644" and .size < 1000000' "$SDLC_WORK/target-tree" >/dev/null ||
      abort "Review $owners manually: expected a regular file smaller than 1 MB"
    api_get "repos/$TARGET/contents/$owners?ref=$1" "$SDLC_WORK/owners.json" || abort "Cannot read $owners: $API_ERROR"
    decode_content "$SDLC_WORK/owners.json" >"$current"
    [ "$(git hash-object --no-filters "$current")" = "$(jq -r --arg path "$owners" '.files[$path].sha' "$SDLC_WORK/target-tree")" ] ||
      abort "Cannot safely preserve $owners"
  fi
  cp "$current" "$SDLC_WORK/new-owners"
  for pattern in /.specify/ /specs/ /.sdlc/; do
    if awk -v path="$pattern" '$1 == path { found = ($2 ~ /^@[a-zA-Z0-9_.-]+(\/[a-zA-Z0-9_.-]+)?$/) } END {exit !found}' "$current"; then
      ok "$owners covers $pattern"
    elif [ "$SDLC_MODE" = verify ]; then
      fail "Missing owner for $pattern in $owners"
    elif [ -z "$SPEC_OWNER" ]; then
      fail "Supply --spec-owner @USER or @ORG/TEAM for $pattern in $owners"
    else
      printf '\n%s %s\n' "$pattern" "$SPEC_OWNER" >>"$SDLC_WORK/new-owners"
    fi
  done
  if ! cmp -s "$current" "$SDLC_WORK/new-owners"; then spec_add "$owners" "$SDLC_WORK/new-owners"; fi
}

spec_pr() { # BASE
  local body tree branch commit rc=0 pull
  body=$(jq -sc --arg base "$(jq -r .sha "$SDLC_WORK/target-tree")" '{base_tree: $base, tree: .}' "$SDLC_WORK/spec-changes")
  api_send POST "repos/$TARGET/git/trees" "$body" || abort "Cannot stage spec files: $API_ERROR"
  tree=$(jq -r .sha "$SDLC_WORK/response")
  [[ $tree =~ $SHA_PATTERN ]] || abort 'Invalid spec setup tree'
  branch="sdlc/spec-setup-${tree:0:12}"
  api_get "repos/$TARGET/git/ref/heads/$branch" "$SDLC_WORK/ref.json" || rc=$?
  if [ "$rc" = 4 ]; then
    body=$(jq -cn --arg base "$1" --arg tree "$tree" '{message: "Prepare target spec files for human review", tree: $tree, parents: [$base]}')
    api_send POST "repos/$TARGET/git/commits" "$body" || abort "Cannot commit spec files: $API_ERROR"
    commit=$(jq -r .sha "$SDLC_WORK/response")
    [[ $commit =~ $SHA_PATTERN ]] || abort 'Invalid spec setup commit'
    body=$(jq -cn --arg ref "refs/heads/$branch" --arg sha "$commit" '{ref: $ref, sha: $sha}')
    api_send POST "repos/$TARGET/git/refs" "$body" || abort "Cannot create $branch: $API_ERROR"
  else
    [ "$rc" = 0 ] || abort "Cannot inspect $branch: $API_ERROR"
    commit=$(jq -r .object.sha "$SDLC_WORK/ref.json")
    api_get "repos/$TARGET/git/commits/$commit" "$SDLC_WORK/commit.json" || abort "Cannot inspect $commit: $API_ERROR"
    jq -e --arg tree "$tree" --arg base "$1" '.tree.sha == $tree and [.parents[].sha] == [$base]' "$SDLC_WORK/commit.json" >/dev/null ||
      abort "$branch changed; review it manually"
  fi
  api_get "repos/$TARGET/pulls?state=open&head=$(uri "$TARGET_OWNER:$branch")&base=$(uri "$TARGET_BRANCH")" "$SDLC_WORK/spec-pulls" ||
    abort "Cannot inspect spec setup pull requests: $API_ERROR"
  pull=$(jq -r '.[0].html_url // empty' "$SDLC_WORK/spec-pulls")
  if [ -z "$pull" ]; then
    body=$(jq -cn --arg head "$branch" --arg base "$TARGET_BRANCH" '{head: $head, base: $base,
      title: "Prepare target spec files", body: "Review the target constitution, owner rules, pinned assets and CI / Spec before merging. This does not enable spec mode."}')
    api_send POST "repos/$TARGET/pulls" "$body" || abort "Cannot open spec setup pull request: $API_ERROR"
    pull=$(jq -r .html_url "$SDLC_WORK/response")
  fi
  ok "Review the spec setup pull request: $pull"
}

check_spec() { # REF
  [ "$SPEC" = 1 ] || return 0
  local base path sha directory target_tree=$SDLC_WORK/target-tree control_tree=$SDLC_WORK/control-tree
  local memory=.specify/memory/constitution.md workflow=.github/workflows/sdlc-spec.yml
  section "Spec files in $TARGET"
  note 'Human: write or approve the first constitution. Review the owner rules and the setup pull request.'
  note "Administrator: allow $CONTROL/.github/actions/spec-check@$1 and require CI / Spec and code owner review on $TARGET_BRANCH."
  note 'Administrator: protect agentic/spec-* and agentic/build-* and configure labels before enabling spec intake.'
  [ "$FAILS" = 0 ] || return 0
  command -v git >/dev/null 2>&1 || die 'Git is required to verify the pinned spec files'
  [[ -z $SPEC_OWNER || $SPEC_OWNER =~ ^@[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)?$ ]] || abort 'Invalid --spec-owner'
  api_get "repos/$TARGET/git/ref/heads/$TARGET_BRANCH" "$SDLC_WORK/spec-base" || abort "Cannot read $TARGET_BRANCH: $API_ERROR"
  base=$(jq -r .object.sha "$SDLC_WORK/spec-base")
  [[ $base =~ $SHA_PATTERN ]] || abort 'Invalid target base'
  spec_tree "$TARGET" "$base" "$target_tree"
  spec_tree "$CONTROL" "$1" "$control_tree"
  for path in .github/actions/spec-check/action.yml .github/sdlc/templates/sdlc-spec.yml; do
    sha=$(git hash-object --no-filters "$ROOT/$path")
    jq -e --arg path "$path" --arg sha "$sha" '.files[$path] | .mode == "100644" and .sha == $sha' "$control_tree" >/dev/null ||
      abort "Choose a reviewed receipt pin with the matching $path"
  done
  : >"$SDLC_WORK/spec-changes"
  for directory in .github .github/workflows .specify .specify/memory .specify/templates .specify/prompts specs .sdlc; do
    if jq -e --arg path "$directory" '.files[$path]' "$target_tree" >/dev/null; then
      jq -e --arg path "$directory" '.files[$path].type == "tree"' "$target_tree" >/dev/null || abort "$directory is not a directory"
    elif [ "$directory" = specs ] || [ "$directory" = .sdlc ]; then
      spec_add "$directory/.gitkeep" /dev/null
    fi
  done
  if jq -e --arg path "$memory" '.files[$path]' "$target_tree" >/dev/null; then
    if jq -e --arg path "$memory" '.files[$path] | .mode == "100644" and .size > 0 and .size <= 1000000' "$target_tree" >/dev/null; then
      ok "Keep the human-owned $memory"
    else
      fail "A human must repair $memory"
    fi
  elif [ "$SDLC_MODE" = verify ] || [ ! -f "$CONSTITUTION" ] || [ ! -s "$CONSTITUTION" ] ||
       [ "$(wc -c <"$CONSTITUTION")" -gt 1000000 ] || ! grep -q '[^[:space:]]' "$CONSTITUTION"; then
    fail "Missing $memory; a human must supply --constitution FILE"
  else
    spec_add "$memory" "$CONSTITUTION"
  fi
  spec_owners "$base"
  sed -e "s|__CONTROL_REPOSITORY__|$CONTROL|g" -e "s|__RECEIPT_REF__|$1|g" \
    "$ROOT/.github/sdlc/templates/sdlc-spec.yml" >"$SDLC_WORK/workflow"
  printf '%s\n' .specify/NOTICE.md .specify/spec-kit.lock.json >"$SDLC_WORK/assets"
  jq -r '.files | keys[] | ".specify/" + .' "$ROOT/.specify/spec-kit.lock.json" >>"$SDLC_WORK/assets"
  printf '%s\n' "$workflow" >>"$SDLC_WORK/assets"
  while IFS= read -r path; do
    local file=$ROOT/$path
    if [ "$path" = "$workflow" ]; then file=$SDLC_WORK/workflow; fi
    sha=$(git hash-object --no-filters "$file")
    if [ "$path" != "$workflow" ]; then
      jq -e --arg path "$path" --arg sha "$sha" '.files[$path] | .mode == "100644" and .sha == $sha' "$control_tree" >/dev/null ||
        abort "$path differs from the control pin. Use the matching reviewed checkout and pin."
    fi
    if jq -e --arg path "$path" '.files[$path]' "$target_tree" >/dev/null; then
      jq -e --arg path "$path" --arg sha "$sha" '.files[$path] | .mode == "100644" and .sha == $sha' "$target_tree" >/dev/null ||
        fail "$path differs from the expected file. Review the change manually."
    else
      spec_add "$path" "$file"
    fi
  done <"$SDLC_WORK/assets"
  if [ "$FAILS" = 0 ] && [ -s "$SDLC_WORK/spec-changes" ]; then spec_pr "$base"; fi
}
