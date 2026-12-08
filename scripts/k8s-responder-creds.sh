#!/usr/bin/env bash
# Applies the responder's identity (k8s/responder/) and writes a kubeconfig holding a
# 24 h token for it. That file is the responder's ONLY cluster credential. Run it again
# when the token expires. The token is never printed.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
. scripts/k8s-lib.sh
need_tools kubectl node
need_context
current=$(kubectl config current-context 2>/dev/null || true)
[ "$current" = "$CONTEXT" ] || die "the current kubectl context is '${current:-none}', not $CONTEXT. Refusing to apply anything."

out_setting=${RESPONDER_KUBECONFIG:-$( [ -f .env ] && sed -n 's/^RESPONDER_KUBECONFIG=//p' .env | tail -1 || true )}
OUT=${out_setting:-.kube/kubeshield-responder.kubeconfig}

k apply -f k8s/responder/serviceaccount.yaml -f k8s/responder/role.yaml -f k8s/responder/rolebinding.yaml

server=$(k config view --raw --minify -o jsonpath='{.clusters[0].cluster.server}')
ca=$(k config view --raw --minify -o jsonpath='{.clusters[0].cluster.certificate-authority-data}')
reply=$(k create token kubeshield-responder -n kubeshield-system --duration=24h -o json)
field() { printf '%s' "$reply" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(String(JSON.parse(s).status[process.argv[1]])))' "$1"; }
token=$(field token)
expires=$(field expirationTimestamp)

mkdir -p "$(dirname "$OUT")"
umask 077
rm -f "$OUT"   # so the new file gets mode 600 even if an old one was looser
cat >"$OUT" <<YAML
apiVersion: v1
kind: Config
clusters:
  - name: kubeshield
    cluster:
      server: ${server}
      certificate-authority-data: ${ca}
users:
  - name: kubeshield-responder
    user:
      token: ${token}
contexts:
  - name: kubeshield-responder@kubeshield
    context: { cluster: kubeshield, user: kubeshield-responder }
current-context: kubeshield-responder@kubeshield
YAML
chmod 600 "$OUT"
echo "wrote $OUT (kubeshield-responder identity). The token expires at ${expires}."
