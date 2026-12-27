#!/usr/bin/env bash
# Runs this repo's checks in order and stops at the first failure.
# To use it in another repo, edit only the list at the bottom.
set -u
cd "$(dirname "$0")/.." || exit 1

steps=0

# step NAME COMMAND [ARGS...]
step() {
  local name=$1 code
  shift
  echo "==> $name"
  "$@"
  code=$?
  if [ "$code" -ne 0 ]; then
    echo "FAILED: $name (exit code $code). Any later checks were not run." >&2
    exit "$code"
  fi
  steps=$((steps + 1))
}

# Every shell script parses.
shell_syntax() {
  local file count=0
  while IFS= read -r file; do
    [ -f "$file" ] || continue
    bash -n "$file" || return 1
    count=$((count + 1))
  done < <(git ls-files --cached --others --exclude-standard -- '*.sh')
  [ "$count" -gt 0 ] || { echo "  found no shell scripts to check" >&2; return 1; }
}

# factory.yaml is valid, and matches the reviewer files one to one.
factory_config() {
  local config=factory/factory.yaml bad=0 reviewers name file front
  problem() { echo "  $1" >&2; bad=1; }

  reviewers=$(awk '
    function finish() {
      if (name == "") return
      if (mode == "") fail("reviewer " name " has no mode")
      if (!paths) fail("reviewer " name " has no paths")
      print name
    }
    function fail(text) { print "  " FILENAME ": " text > "/dev/stderr"; bad = 1 }
    /^ *(#|$)/ { next }
    { sub(/ +#.*$/, "") }
    /^max_fix_rounds: [0-9]+$/ { rounds = 1; next }
    /^reviewers:$/ { list = 1; next }
    list && /^  [a-z0-9-]+:$/ { finish(); name = $1; sub(/:$/, "", name); mode = ""; paths = 0; next }
    name != "" && /^    mode: (off|trial|on)$/ { mode = $2; next }
    name != "" && /^    paths:$/ { next }
    name != "" && /^      - [^ ]/ { paths++; next }
    { fail("line " NR " is not valid: " $0) }
    END {
      finish()
      if (!rounds) fail("max_fix_rounds must be a whole number")
      exit bad
    }' "$config") || return 1

  for name in $reviewers; do
    file=.claude/agents/review-$name.md
    [ -f "$file" ] || problem "$config lists '$name', but $file does not exist"
  done

  for file in .claude/agents/review-*.md; do
    [ -f "$file" ] || continue
    name=${file##*/review-}
    name=${name%.md}
    front=$(awk 'NR == 1 { next } /^---$/ { exit } { print }' "$file")
    printf '%s\n' "$reviewers" | grep -qxF -- "$name" ||
      problem "$file has no entry in $config"
    printf '%s\n' "$front" | grep -qxF -- "name: review-$name" ||
      problem "$file must have the line 'name: review-$name'"
    printf '%s\n' "$front" | grep -qxE 'tools: (Read|Grep|Glob)(, (Read|Grep|Glob))*' ||
      problem "$file must be read-only: 'tools:' may list only Read, Grep and Glob"
  done

  for file in .claude/agents/review-*.md .claude/skills/{refine,build}-ticket/SKILL.md; do
    [ -f "$file" ] || continue
    ! grep -q '^model:' "$file" ||
      problem "$file names a model. Leave it out, so the factory works with any model"
  done

  return "$bad"
}

# This repo's checks. In another repo, add its build, tests and lint here, such as:
#   step "build" npm run build
step "shell syntax" shell_syntax
step "factory config" factory_config

if [ "$steps" -eq 0 ]; then
  echo "FAILED: check.sh has no checks, so it cannot show that anything works." >&2
  exit 1
fi
echo "PASSED: $steps checks"
