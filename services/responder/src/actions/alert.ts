// Alert: marks an incident as acknowledged by two named people. It never touches the
// cluster, so it runs even with RESPONSE_EXECUTE off, and it cannot be undone.
import type { Action } from '../types.js';

export const alert: Action = {
  needsCluster: false,

  async plan(_ctx, request) {
    return {
      ok: true,
      plan: { summary: `Mark incident ${request.incident_id} as acknowledged. No change to the cluster.`, steps: [`Mark incident ${request.incident_id} as acknowledged. No change to the cluster.`], objects: [] },
      dryRun: { passed: true, skipped: true, reason: 'no cluster call', calls: [] },
    };
  },

  async execute(ctx, request) {
    if (!(await ctx.approverStillValid())) {
      return { status: 'failed', result: { code: 'approver_not_valid', message: 'The approver is no longer an active admin' } };
    }
    ctx.logger.warn({ incident_id: request.incident_id, requested_by: request.requested_by, approved_by: request.decided_by }, 'response.alert');
    return { status: 'done', result: { acknowledged: true } };
  },

  inverse: () => null,
};
