# Shared by the k8s-*.sh scripts. Every kubectl call goes through `k` so it can
# only ever reach this project's cluster.
CLUSTER=kubeshield
CONTEXT=kind-kubeshield
# kind and kubectl live in ~/.local/bin, which a fresh shell may not have on PATH yet.
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) PATH="$HOME/.local/bin:$PATH" ;; esac

die() { echo "error: $*" >&2; exit 1; }
k() { kubectl --context "$CONTEXT" "$@"; }

need_tools() {
  for t in "$@"; do
    command -v "$t" >/dev/null || die "$t is not installed (install it from its official site)"
  done
}
need_context() {
  kubectl config get-contexts -o name 2>/dev/null | grep -qx "$CONTEXT" \
    || die "kubectl context $CONTEXT not found. Run npm run k8s:up first. Refusing to use any other cluster."
}
