#!/usr/bin/env bash
# Creates the local kind cluster (if missing), applies namespaces, the watcher's
# read-only RBAC and the four demo workloads, waits until they are Ready, then
# writes the watcher's restricted kubeconfig. Safe to run again.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
. scripts/k8s-lib.sh

need_tools docker kind kubectl
docker info >/dev/null 2>&1 || die "cannot reach Docker. Is it running? (sudo systemctl start docker)"

if kind get clusters 2>/dev/null | grep -qx "$CLUSTER"; then
  echo "cluster $CLUSTER already exists"
else
  echo "creating cluster $CLUSTER (first time takes a few minutes: it pulls the node image)"
  kind create cluster --config k8s/kind-config.yaml
fi
need_context

echo "applying namespaces, RBAC and demo workloads"
k apply -f k8s/namespaces.yaml
k apply -f k8s/rbac/watcher.yaml
k apply -f k8s/demo/payments.yaml -f k8s/demo/legacy-batch.yaml -f k8s/demo/node-agent.yaml -f k8s/demo/old-cache.yaml

echo "waiting for the demo workloads to be Ready"
ok=1
for w in payments/deployment/payments batch/deployment/legacy-batch platform/daemonset/node-agent legacy/deployment/old-cache; do
  ns=${w%%/*}; obj=${w#*/}
  k -n "$ns" rollout status "$obj" --timeout=180s || ok=0
done
if [ "$ok" != 1 ]; then
  k get pods -A -o wide | grep -Ev '^(kube-system|local-path-storage) ' || true
  die "some demo pods are not Ready. If one shows ImagePullBackOff, docker pull the image and run: kind load docker-image <image> --name kubeshield"
fi

bash scripts/watcher-kubeconfig.sh
echo
k get pods -A -o wide --field-selector=metadata.namespace!=kube-system,metadata.namespace!=local-path-storage
echo
echo "cluster ready. kubectl commands for it need: --context $CONTEXT"
