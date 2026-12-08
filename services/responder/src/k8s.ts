// The ONLY file of the responder that imports @kubernetes/client-node. It loads exactly
// the kubeconfig file it is given (the responder's own), never the default one.
// Errors are reduced to a status and the API server's message: the client's own error
// text includes response headers and bodies and is never logged or stored.
import * as k8s from '@kubernetes/client-node';
import { ClusterError, type Cluster, type NetworkPolicyObject, type PodInfo, type PolicyInfo } from './cluster.js';
import { clean } from './text.js';

const TIMEOUT_MS = 8_000;

/** Per-call options: a deadline, a recognisable user agent and optionally a content type. */
function options(contentType?: string): k8s.ConfigurationOptions {
  const header = k8s.setHeaderMiddleware(contentType ? 'Content-Type' : 'User-Agent', contentType ?? 'kubeshield-responder');
  return {
    middleware: [
      {
        pre: (request) => {
          request.setSignal(AbortSignal.timeout(TIMEOUT_MS));
          return header.pre(request);
        },
        post: header.post,
      },
    ],
    middlewareMergeStrategy: 'append',
  };
}

export function toClusterError(err: unknown): ClusterError {
  if (err instanceof ClusterError) return err;
  const e = err as { code?: unknown; body?: unknown; name?: unknown; cause?: { code?: unknown } } | null;
  if (typeof e?.code === 'number') {
    let message: unknown;
    try {
      const body = typeof e.body === 'string' ? (JSON.parse(e.body) as { message?: unknown }) : (e.body as { message?: unknown } | undefined);
      message = body?.message;
    } catch {
      message = undefined;
    }
    return new ClusterError(e.code, clean(message ?? `HTTP ${e.code}`));
  }
  const code = typeof e?.cause?.code === 'string' ? e.cause.code : typeof e?.code === 'string' ? e.code : String(e?.name ?? 'error');
  return new ClusterError(null, clean(`no answer from the cluster (${code})`));
}

async function call<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw toClusterError(err);
  }
}

async function orNull<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await call(fn);
  } catch (err) {
    if ((err as ClusterError).status === 404) return null;
    throw err;
  }
}

function policyInfo(p: k8s.V1NetworkPolicy): PolicyInfo {
  const selector = p.spec?.podSelector ?? {};
  return {
    name: p.metadata?.name ?? '',
    labels: { ...(p.metadata?.labels ?? {}) },
    podSelector: {
      ...(selector.matchLabels ? { matchLabels: { ...selector.matchLabels } } : {}),
      ...(selector.matchExpressions
        ? { matchExpressions: selector.matchExpressions.map((e) => ({ key: e.key, operator: e.operator, ...(e.values ? { values: [...e.values] } : {}) })) }
        : {}),
    },
    policyTypes: [...(p.spec?.policyTypes ?? [])],
    ingressRules: p.spec?.ingress?.length ?? 0,
    egressRules: p.spec?.egress?.length ?? 0,
  };
}

export function createCluster(kubeconfigFile: string): Cluster {
  const kc = new k8s.KubeConfig();
  kc.loadFromFile(kubeconfigFile);
  const core = kc.makeApiClient(k8s.CoreV1Api);
  const net = kc.makeApiClient(k8s.NetworkingV1Api);
  const auth = kc.makeApiClient(k8s.AuthorizationV1Api);
  const dry = (dryRun: boolean) => (dryRun ? { dryRun: 'All' } : {});

  return {
    async canI(c) {
      const review = await call(() =>
        auth.createSelfSubjectAccessReview(
          {
            body: {
              spec: {
                resourceAttributes: {
                  verb: c.verb,
                  group: c.group,
                  resource: c.resource,
                  ...(c.subresource ? { subresource: c.subresource } : {}),
                  ...(c.namespace ? { namespace: c.namespace } : {}),
                },
              },
            },
          },
          options(),
        ),
      );
      return review.status?.allowed === true;
    },

    async getPod(namespace, name): Promise<PodInfo | null> {
      const pod = await orNull(() => core.readNamespacedPod({ name, namespace }, options()));
      if (!pod) return null;
      // Copy these fields and drop the rest of the object at once.
      return {
        uid: pod.metadata?.uid ?? '',
        phase: pod.status?.phase ?? 'Unknown',
        hostNetwork: pod.spec?.hostNetwork === true,
        labels: pod.metadata?.labels ? { ...pod.metadata.labels } : null,
      };
    },

    async patchPod(namespace, name, ops, o) {
      await call(() => core.patchNamespacedPod({ name, namespace, body: ops, ...dry(o.dryRun) }, options(k8s.PatchStrategy.JsonPatch)));
    },

    async listPolicies(namespace) {
      const list = await call(() => net.listNamespacedNetworkPolicy({ namespace }, options()));
      return list.items.map(policyInfo);
    },

    async getPolicy(namespace, name) {
      const p = await orNull(() => net.readNamespacedNetworkPolicy({ name, namespace }, options()));
      return p ? policyInfo(p) : null;
    },

    async createPolicy(namespace, policy: NetworkPolicyObject, o) {
      await call(() => net.createNamespacedNetworkPolicy({ namespace, body: policy, ...dry(o.dryRun) }, options()));
    },

    async deletePolicy(namespace, name, o) {
      await call(() => net.deleteNamespacedNetworkPolicy({ name, namespace, ...dry(o.dryRun) }, options()));
    },
  };
}
