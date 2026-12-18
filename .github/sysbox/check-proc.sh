#!/bin/bash
set -euo pipefail

args=(--ro-bind / / --dev /dev --unshare-pid)
status=0
error=$(LC_ALL=C bwrap "${args[@]}" --proc /proc true 2>&1) || status=$?
echo "- Fresh /proc exited $status with \`$error\`"
if [[ $status != 1 || "$error" != "bwrap: Can't mount proc on /newroot/proc: Invalid argument" ]]; then
  echo "Expected the remote Ubuntu /proc mount failure."
  exit 1
fi

bwrap "${args[@]}" true
echo "- Inherited /proc succeeded"
