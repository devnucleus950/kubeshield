#!/usr/bin/env bash
# Writes a kubeconfig for the watcher that uses the read-only ks-watcher identity,
# never your admin credentials. The token expires after 8 hours; run
# `npm run k8s:watcher-kubeconfig` again to refresh it.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
. scripts/k8s-lib.sh
need_tools kubectl
need_context

OUT=${WATCHER_KUBECONFIG:-.kube/watcher.kubeconfig}
server=$(k config view --raw --minify -o jsonpath='{.clusters[0].cluster.server}')
ca=$(k config view --raw --minify -o jsonpath='{.clusters[0].cluster.certificate-authority-data}')
token=$(k create token ks-watcher -n kubeshield-system --duration=8h)

mkdir -p "$(dirname "$OUT")"
umask 077   # the file holds a live token: readable by you only
cat >"$OUT" <<YAML
apiVersion: v1
kind: Config
clusters:
  - name: kubeshield
    cluster:
      server: ${server}
      certificate-authority-data: ${ca}
users:
  - name: ks-watcher
    user:
      token: ${token}
contexts:
  - name: ks-watcher@kubeshield
    context: { cluster: kubeshield, user: ks-watcher }
current-context: ks-watcher@kubeshield
YAML
echo "wrote $OUT (read-only ks-watcher identity, valid for 8 hours)"
