#!/usr/bin/env bash
# Deletes the local kind cluster and the two kubeconfig files. Safe if none exists.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
. scripts/k8s-lib.sh
need_tools kind
kind delete cluster --name "$CLUSTER"
rm -f "${WATCHER_KUBECONFIG:-.kube/watcher.kubeconfig}" "${RESPONDER_KUBECONFIG:-.kube/kubeshield-responder.kubeconfig}"
echo "cluster $CLUSTER removed"
