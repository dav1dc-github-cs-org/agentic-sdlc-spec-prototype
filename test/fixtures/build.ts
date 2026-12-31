import { buildHash, digest, planHash } from '../../src/domain.ts';
import type { Lifecycle } from '../../src/lifecycle.ts';

export function registerFrozenBuild(state: Lifecycle, grants: string[] = []) {
  const requirements = [{ id: 'REQ-012-001', hash: digest('requirement') }];
  state.kind = 'build';
  state.build = { requestedBy: state.requester, grants, specSha: state.baseSha, specHash: digest('spec'),
    constitutionHash: digest('constitution'), controlConstitutionHash: digest('control'), manifestHash: null,
    requirements, conflicts: [], planChanges: [],
    scope: { added: [], modified: ['REQ-012-001'], retired: [], rework: [] } };
  if (state.plan) {
    state.plan.policy = { requirements, mutableTests: grants, allowTaskSplits: false, dependencies: [], vendorSecurityPatches: [] };
    state.plan.buildHash = buildHash(state.build);
    state.plan.hash = planHash(state.plan);
    if (state.approval) state.approval.planHash = state.plan.hash;
  }
  return state.build;
}
