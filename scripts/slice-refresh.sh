#!/usr/bin/env bash
#
# After a rebase you did yourself: install and regenerate what the base brought.
# The land does this after its own rebase. It is `azelf refresh` for a worktree
# that has the shims and not the binary on PATH, which is every slice worktree.
#
#   ./scripts/slice-refresh.sh          # the slice this worktree is on
#   ./scripts/slice-refresh.sh 42       # a slice by ticket, from any checkout
#
# Runs the install step when the base brought a manifest or lockfile, and each
# `refresh` step of slice.config.ts whose `when` matches what it brought. With
# nothing due it says so in one line. It commits nothing: commit what a step
# changed, then run the gates. Exits 1 when a step fails.
set -euo pipefail

# The package, from THIS file: a consumer reaches it through a shim in its own
# scripts/, so $0 is the shim and only BASH_SOURCE names the package.
azelf_dir="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." && pwd -P)"

if ! command -v bun >/dev/null 2>&1; then
  echo "error: 'bun' is not on PATH, and slice.config.ts is read through it." >&2
  exit 1
fi

exec bun "$azelf_dir/scripts/slice-run.ts" --refresh "$@"
