// Which process an event came from, read from what is already stored on the event.
//
// Field audit (Phase 3 step 1, checked against Falco's "Supported Fields" reference):
// - proc.pid / proc.ppid are the HOST view. Phase 1 stores them in events.proc_pid
//   and events.proc_ppid.
// - proc.vpid / proc.pvpid are the same ids as seen inside the container's own PID
//   namespace (the container's main process is 1). They are not columns; they stay
//   in events.raw.output_fields.
// - proc.name and proc.pname are cut by the kernel to about 15 characters, so a
//   name is never compared with the basename of proc.exepath.
// - proc.exepath is the full executable path; proc.cmdline is name plus args
//   (Falco cuts it at 4096 bytes).
// - Falco's ancestor fields (proc.aname[N], proc.apid[N]) carry HOST pids only;
//   there is no container-namespace ancestor pid, so mixing them with vpid would
//   build a wrong tree. Ancestors are therefore not read from events (the tree
//   builder still accepts them, see tree.ts).
//
// The tree uses the container view (vpid/pvpid) when the event has it, and falls
// back to the host view (proc_pid/proc_ppid) only when vpid is absent, which is
// the case for events sent before Phase 3. One sender is configured one way, so a
// container's events use one view consistently.

export const PROCESS_OUTPUT_FIELDS = ['proc.vpid', 'proc.pvpid', 'proc.pname', 'proc.exepath'] as const;

export interface ProcessColumns {
  proc_name: string | null;
  proc_cmdline: string | null;
  proc_pid: number | null;
  proc_ppid: number | null;
}

export interface ProcessFields {
  pid: number | null;
  ppid: number | null;
  name: string | null;
  parentName: string | null;
  exePath: string | null;
  cmdline: string | null;
  /** Which PID view the pid/ppid came from; null when the event has no pid at all. */
  pidView: 'container' | 'host' | null;
}

function str(fields: Record<string, unknown>, key: string): string | null {
  const v = fields[key];
  return typeof v === 'string' && v !== '' ? v : null;
}

function int(fields: Record<string, unknown>, key: string): number | null {
  const v = fields[key];
  if (typeof v === 'number' && Number.isSafeInteger(v)) return v;
  if (typeof v === 'string' && /^-?\d{1,15}$/.test(v)) return Number(v);
  return null;
}

/** `outputFields` is the subset of raw.output_fields named in PROCESS_OUTPUT_FIELDS (or all of it). */
export function extractProcess(columns: ProcessColumns, outputFields: Record<string, unknown> | null): ProcessFields {
  const f = outputFields ?? {};
  const vpid = int(f, 'proc.vpid');
  const container = vpid !== null;
  const pid = container ? vpid : columns.proc_pid;
  return {
    pid,
    ppid: container ? int(f, 'proc.pvpid') : columns.proc_ppid,
    name: columns.proc_name,
    parentName: str(f, 'proc.pname'),
    exePath: str(f, 'proc.exepath'),
    cmdline: columns.proc_cmdline,
    pidView: pid === null ? null : container ? 'container' : 'host',
  };
}
