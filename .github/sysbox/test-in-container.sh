#!/bin/bash
# Runs the sandbox tests as uid 1000 inside a Sysbox 0.6 system container, where the kernel refuses a fresh /proc.
# /src is the checkout, /opt/mise the data folder of the mise at /usr/local/bin, and /out collects the job summary.
set -euo pipefail

summary=/out/summary.md
note() { printf '%s\n' "$*" | tee -a "$summary"; }

apt-get update -qq
packages=(bubblewrap ca-certificates git libatomic1 python3)
apt-get install -y -qq --no-install-recommends "${packages[@]}" >/dev/null
dpkg-query -W "${packages[@]}"

useradd -m -u 1000 tester
as_tester() { runuser -u tester -- env HOME=/home/tester PATH=/usr/local/bin:/usr/bin:/bin MISE_DATA_DIR=/opt/mise "$@"; }
probe() {
  local out
  if out=$(as_tester bwrap "$@" true 2>&1); then echo ok; else echo "$out"; fi
}

note "### Sysbox ${RUNTIME_VERSION}, $(as_tester bwrap --version)"
note "- kernel: $(uname -r)"
note "- root mount: $(awk '$5 == "/" {print $6, $9}' /proc/self/mountinfo)"
root_bind=$(probe --ro-bind / / --dev /dev)
fresh_proc=$(probe --ro-bind / / --dev /dev --unshare-pid --proc /proc)
note "- \`--ro-bind / /\`: ${root_bind}"
note "- \`--ro-bind / / --unshare-pid --proc /proc\`: ${fresh_proc}"
if [ "$root_bind" != ok ] || [[ "$fresh_proc" != *"Can't mount proc on /newroot/proc"* ]]; then
  note "The container no longer fails the way this job reproduces, so its result would mean nothing."
  exit 1
fi

cp -a /src /home/tester/repo
chown -R tester: /home/tester/repo
cd /home/tester/repo
as_tester MISE_TRUSTED_CONFIG_PATHS="$PWD" SANDBOX_TESTS=required SANDBOX_PROC=inherited mise run test
