-- What the watcher knows about the cluster: one row per pod instance, and one
-- row per container. workload_containers is the lookup that turns a Falco
-- container ID into a pod (and through it, a Deployment).

CREATE TABLE workloads (
  pod_uid          text        PRIMARY KEY,           -- a recreated pod gets a new UID, so history stays separate
  namespace        text        NOT NULL,
  pod_name         text        NOT NULL,
  node_name        text,                              -- null until the pod is scheduled
  owner_kind       text        NOT NULL,              -- Deployment, DaemonSet, StatefulSet, Job, Node, ... or Pod
  owner_name       text        NOT NULL,              -- the pod's own name when owner_kind is Pod
  service_account  text,
  labels           jsonb       NOT NULL DEFAULT '{}', -- labels only, never annotations
  host_network     boolean     NOT NULL DEFAULT false,
  host_pid         boolean     NOT NULL DEFAULT false,
  host_ipc         boolean     NOT NULL DEFAULT false,
  any_privileged   boolean     NOT NULL DEFAULT false,
  first_seen       timestamptz NOT NULL DEFAULT now(),
  last_seen        timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz                        -- set when the pod disappears; the row is never deleted
);

CREATE INDEX workloads_pod_idx   ON workloads (namespace, pod_name);
CREATE INDEX workloads_owner_idx ON workloads (owner_kind, owner_name);

CREATE TABLE workload_containers (
  container_id        text    PRIMARY KEY,            -- full 64-hex ID, runtime prefix (containerd://) removed
  container_id_short  text    NOT NULL,               -- first 12 characters: what Falco sends
  pod_uid             text    NOT NULL REFERENCES workloads (pod_uid) ON DELETE CASCADE,
  container_name      text    NOT NULL,
  kind                text    NOT NULL,               -- app, init or ephemeral (kubectl debug adds ephemeral ones)
  image               text    NOT NULL,               -- as written in the pod spec
  privileged          boolean NOT NULL DEFAULT false,
  CONSTRAINT workload_containers_id_format CHECK (container_id ~ '^[0-9a-f]{64}$'),
  CONSTRAINT workload_containers_short_matches CHECK (container_id_short = left(container_id, 12)),
  CONSTRAINT workload_containers_kind CHECK (kind IN ('app', 'init', 'ephemeral'))
);

CREATE INDEX workload_containers_short_idx ON workload_containers (container_id_short);
CREATE INDEX workload_containers_pod_idx   ON workload_containers (pod_uid);
