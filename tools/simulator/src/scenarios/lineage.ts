// Shared building blocks for the Phase 3 scenarios: events that carry a full,
// fixed process lineage, so fixtures and process trees are stable.
//
// PIDs are the container's own view (proc.vpid): the container's main process
// is 1. The host view (proc.pid) is the same number plus a fixed offset, the way
// a real node would show it.
import { falcoEvent, type Container, type Proc } from '../events.js';
import type { RuleDef } from '../rules.js';
import type { ScenarioContext } from '../scenario.js';

/** Documentation-range address (RFC 5737): looks public, can never be a real host. */
export const ATTACKER_IP = '203.0.113.9';
const HOST_PID_OFFSET = 48_000;

export const EXE: Record<string, string> = {
  sh: '/bin/sh',
  bash: '/bin/bash',
  cat: '/bin/cat',
  curl: '/usr/bin/curl',
  nc: '/usr/bin/nc',
  kubectl: '/usr/local/bin/kubectl',
  node: '/usr/local/bin/node',
  'apt-get': '/usr/bin/apt-get',
};

/** A process with both pid views and its executable path. A pvpid of 0 means "parent outside the container". */
export function proc(name: string, cmdline: string, vpid: number, pvpid: number, pname: string): Proc {
  return {
    name,
    cmdline,
    pid: HOST_PID_OFFSET + vpid,
    ppid: pvpid === 0 ? 1 : HOST_PID_OFFSET + pvpid,
    pname,
    vpid,
    pvpid,
    exepath: EXE[name] ?? `/usr/bin/${name}`,
  };
}

export interface Step {
  at: number; // ms from the scenario start
  rule: RuleDef;
  proc: Proc;
  fields?: Record<string, unknown>;
  part?: 'bursts' | 'late';
}

export function event(ctx: ScenarioContext, c: Container, step: Step): Record<string, unknown> {
  return falcoEvent(ctx, { rule: step.rule, container: c, proc: step.proc, offsetMs: step.at, extraFields: step.fields });
}

/** fd fields for an outbound TCP connection from the pod to ip:port. */
export function outbound(c: Container, ip: string, port: number, clientPort: number): Record<string, unknown> {
  return {
    'fd.name': `${c.podIp}:${clientPort}->${ip}:${port}`,
    'fd.cip': c.podIp,
    'fd.cport': clientPort,
    'fd.sip': ip,
    'fd.sport': port,
  };
}
