#!/bin/bash
# Runs the sandbox tests as uid 1000 inside an Ubuntu 22.04 Sysbox container, where the kernel refuses a fresh /proc.
# /src is the checkout, /opt/mise the data folder of the mise at /usr/local/bin, and /out collects the job summary.
set -euo pipefail

summary=/out/summary.md
note() { printf '%s\n' "$*" | tee -a "$summary"; }

apt-get update -qq
apt-get install -y -qq --no-install-recommends bubblewrap=0.6.1-1ubuntu0.3 ca-certificates git libatomic1 python3 >/dev/null

useradd -m -u 1000 tester
as_tester() { runuser -u tester -- env HOME=/home/tester PATH=/usr/local/bin:/usr/bin:/bin MISE_DATA_DIR=/home/tester/mise "$@"; }

note "### Sysbox ${RUNTIME_VERSION}, $(as_tester bwrap --version)"
note "- kernel: $(uname -r)"
note "- root mount: $(awk '$5 == "/" {print $6, $9}' /proc/self/mountinfo)"
as_tester bash /src/.github/sysbox/check-proc.sh 2>&1 | tee -a "$summary"

cp -a /src /home/tester/repo
# The runtime protection test needs a writable Node installation. Keep the runner's tool cache mounted read-only.
mkdir /home/tester/mise
cp -a /opt/mise/installs /home/tester/mise/
chown -R tester: /home/tester/repo /home/tester/mise
cd /home/tester/repo
as_tester MISE_TRUSTED_CONFIG_PATHS="$PWD" SANDBOX_TESTS=required SANDBOX_PROC=inherited mise run test
