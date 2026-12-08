#!/usr/bin/env bash
# Proves with real traffic that this cluster ENFORCES NetworkPolicy. A network plugin
# that ignores policies would make "isolate" silently useless. Uses your normal login:
# it tests the cluster, not the responder. Exit 0 = PASS, 1 = FAIL.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
. scripts/k8s-lib.sh
need_tools kubectl
need_context

namespaces=${RESPONSE_NAMESPACES:-$( [ -f .env ] && sed -n 's/^RESPONSE_NAMESPACES=//p' .env | tail -1 || true )}
NS=${namespaces%%,*}
NS=${NS:-payments}
IMAGE=busybox:1.38.0
n() { k -n "$NS" "$@"; }

cleanup() {
  n delete networkpolicy ks-netpol-deny --ignore-not-found >/dev/null 2>&1 || true
  n delete pod ks-netpol-target ks-netpol-probe --ignore-not-found --grace-period=1 >/dev/null 2>&1 || true
}
trap cleanup EXIT
cleanup

echo "== NetworkPolicy check in namespace $NS (image $IMAGE)"
n apply -f - >/dev/null <<YAML
apiVersion: v1
kind: Pod
metadata:
  name: ks-netpol-target
  labels: { app: ks-netpol-target }
spec:
  automountServiceAccountToken: false
  containers:
    - name: web
      image: $IMAGE
      command: ["sh", "-c", "mkdir -p /tmp/www && echo ok > /tmp/www/index.html && exec httpd -f -p 8080 -h /tmp/www"]
---
apiVersion: v1
kind: Pod
metadata:
  name: ks-netpol-probe
  labels: { app: ks-netpol-probe }
spec:
  automountServiceAccountToken: false
  containers:
    - name: probe
      image: $IMAGE
      command: ["sleep", "600"]
YAML
n wait --for=condition=Ready pod/ks-netpol-target pod/ks-netpol-probe --timeout=90s >/dev/null
ip=$(n get pod ks-netpol-target -o jsonpath='{.status.podIP}')

reaches() { n exec ks-netpol-probe -- wget -q -T 3 -O /dev/null "http://$ip:8080/" >/dev/null 2>&1; }
# A new policy takes a moment to apply: try for a while before judging.
expect() { # $1 = open|blocked, $2 = description
  for _ in 1 2 3 4 5; do
    if reaches; then state=open; else state=blocked; fi
    if [ "$state" = "$1" ]; then echo "  ok: $2 ($state)"; return 0; fi
    read -r -t 2 <> <(:) || true
  done
  echo "FAIL: $2: expected $1, got $state"
  exit 1
}

expect open "before any policy, the probe reaches the target"
n apply -f - >/dev/null <<'YAML'
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: ks-netpol-deny
spec:
  podSelector: { matchLabels: { app: ks-netpol-target } }
  policyTypes: ["Ingress", "Egress"]
YAML
expect blocked "with a deny-all policy, the probe times out"
n delete networkpolicy ks-netpol-deny >/dev/null
expect open "with the policy deleted, the probe reaches it again"
echo "PASS: this cluster enforces NetworkPolicy"
