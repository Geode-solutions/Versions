#!/usr/bin/env bash
# Closes the issues referenced with a closing keyword ("Fixes #123") in the commits a push brought to master,
# or in the descriptions of the pull requests these commits merged.
# The PRs target next, not the default branch, so GitHub never closes these issues itself.
# Usage: close-issues.sh <owner/repo> <before> <after>  (GH_TOKEN set, run inside the repository checkout)
# LABEL=<label> adds this label to the open issues instead of closing them (label-issues action).
# DRY_RUN=1 only prints the issues it would close or label.
set -euo pipefail

repository=$1
before=$2
after=$3
owner=${repository%%/*}
comment="Released: the fix reached master${RUN_URL:+ in $RUN_URL}"

# GitHub's closing keywords, then a reference: #N, owner/repo#N or an issue URL
keyword='(close[sd]?|fix(e[sd])?|resolve[sd]?):?[[:space:]]+'
name='[A-Za-z0-9_.-]+'
reference="(${name}/${name})?#[0-9]+|https://github\.com/${name}/${name}/issues/[0-9]+"

# The commit messages, then the descriptions of the merged pull requests: a merge commit
# ("Merge pull request #N from ...") or a squash commit ("subject (#N)") does not carry the description.
# Like GitHub, a keyword in code (a fenced block or `inline code`) in a description does not count.
texts() {
  git log --format=%B "$before..$after"
  git log --format=%s "$before..$after" \
    | sed -nE 's/^Merge pull request #([0-9]+) .*/\1/p; s/.*\(#([0-9]+)\)$/\1/p' \
    | sort -un \
    | while read -r pr; do
        if ! body=$(gh api "repos/$repository/pulls/$pr" --jq '.body // ""' 2>/dev/null); then
          echo "::warning::$repository#$pr: pull request not found" >&2
          continue
        fi
        printf '%s\n' "$body" \
          | awk '/^[[:space:]]*(```|~~~)/ { fenced = !fenced; next } !fenced' \
          | sed 's/`[^`]*`//g'
      done
}

issues=$(texts \
  | grep -oiE "(^|[^[:alnum:]_])${keyword}(${reference})" \
  | sed -E "s/^[^[:alnum:]]*${keyword}//I" \
  | sed -E "s#^https://github\.com/(${name}/${name})/issues/#\1\##; s#^\##${repository}\##" \
  | sort -u || true)

if [ -z "$issues" ]; then
  echo "No closing keyword in $before..$after"
  exit 0
fi

for issue in $issues; do
  repo=${issue%#*}
  number=${issue#*#}
  # Never touch repositories outside the organization
  if [ "${repo%%/*}" != "$owner" ]; then
    echo "$issue: outside $owner, skipped"
    continue
  fi
  if ! info=$(gh api "repos/$repo/issues/$number" --jq '"\(.state) \(.pull_request != null)"' 2>/dev/null); then
    echo "::warning::$issue: not found"
    continue
  fi
  read -r state is_pr <<< "$info"
  if [ "$is_pr" = "true" ]; then
    echo "$issue: pull request, skipped"
    continue
  fi
  if [ "$state" = "closed" ]; then
    echo "$issue: already closed"
    continue
  fi
  if [ "${DRY_RUN:-}" = "1" ]; then
    if [ -n "${LABEL:-}" ]; then echo "$issue: would label \"$LABEL\""; else echo "$issue: would close"; fi
    continue
  fi
  if [ -n "${LABEL:-}" ]; then
    if gh api "repos/$repo/issues/$number/labels" -f "labels[]=$LABEL" > /dev/null; then
      echo "$issue: labelled \"$LABEL\""
    else
      echo "::warning::$issue: could not label"
    fi
    continue
  fi
  if gh api -X PATCH "repos/$repo/issues/$number" -f state=closed -f state_reason=completed > /dev/null \
    && gh api "repos/$repo/issues/$number/comments" -f body="$comment" > /dev/null; then
    echo "$issue: closed"
  else
    echo "::warning::$issue: could not close"
  fi
done
