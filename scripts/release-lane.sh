#!/usr/bin/env bash
# release-lane.sh <owner/repo> <pr-number>
#
# Prints one JSON object for a live PR:
#   {state, headRefOid, matched, ok, why}
# `matched`/`ok`/`why` come from the release-lane predicate, which is NOT
# written here: it is extracted from the marker-delimited jq in
# .github/workflows/_pr-claim.yml (between `# >>> release-lane.jq` and
# `# <<< release-lane.jq`), the same text pr-claim runs to exempt the PR. One
# predicate, three consumers (pr-claim, release-merge.yml, pr-sweep.yml), so the
# exemption and the merge gate cannot drift apart. A label never decides this:
# the predicate re-reads the PR's author, branch, commits, signatures and files.
#
# Needs GH_TOKEN. Fails (non-zero, no output) on any read or parse problem: the
# callers treat that as "not a release PR" (sweep: skip the merge) or as a
# refusal (release-merge), never as a pass.
set -euo pipefail

repo="${1:?usage: release-lane.sh <owner/repo> <pr>}"
pr="${2:?usage: release-lane.sh <owner/repo> <pr>}"
case "$repo" in */*) ;; *) echo "repo must be owner/name" >&2; exit 2 ;; esac
case "$pr" in (*[!0-9]*|"") echo "pr must be a number" >&2; exit 2 ;; esac

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
workflow="${RELEASE_LANE_WORKFLOW:-$here/../.github/workflows/_pr-claim.yml}"

jq_prog="$(awk '/# >>> release-lane\.jq/{on=1} on{print} /# <<< release-lane\.jq/{on=0}' "$workflow")"
if [ -z "$jq_prog" ]; then
  echo "release-lane.jq markers not found in $workflow" >&2
  exit 1
fi

# shellcheck disable=SC2016
query='query($o:String!,$n:String!,$pr:Int!){repository(owner:$o,name:$n){pullRequest(number:$pr){
  state headRefOid headRefName isCrossRepository body
  author{__typename login}
  files(first:100){pageInfo{hasNextPage} nodes{path}}
  commits(first:100){pageInfo{hasNextPage} nodes{commit{oid message author{user{login}} signature{isValid signer{login}}}}}
}}}'

raw="$(gh api graphql -f query="$query" -F o="${repo%%/*}" -F n="${repo#*/}" -F pr="$pr")"
pr_json="$(printf '%s' "$raw" | jq -c '.data.repository.pullRequest // empty')"
if [ -z "$pr_json" ]; then
  echo "could not read $repo#$pr" >&2
  exit 1
fi
verdict="$(printf '%s' "$pr_json" | jq -c --argjson lanes "${RELEASE_LANES:-null}" "$jq_prog")"
printf '%s' "$pr_json" | jq -c --argjson v "$verdict" '{state, headRefOid} + $v'
