import type { Policy } from './contracts.ts';
import type { Command, Phase } from './domain.ts';
import { feedbackRefusal, type FeaturePull } from './feedback.ts';
import type { Lifecycle, LifecycleKind } from './lifecycle.ts';
import { profileFor, stagePhases } from './profiles.ts';
import { baselineRecheck, exhaustedFeedbackRepair } from './recovery.ts';

export type Role = 'requester' | 'maintainer' | 'other';
type Operation = Command['kind'];
type Rule = { command: Operation; phases: readonly Phase[]; writer?: boolean; deliveryOnly?: boolean; specPhases?: readonly Phase[] };

const running: Phase[] = ['preflighting', 'researching', 'awaiting_approval', 'decomposing', 'coding', 'scanning', 'security',
  'testing', 'validating', 'documenting', 'reviewing', 'publishing', 'triaging', 'amending', 'awaiting_amendment',
  'integrating', 'maintaining'];
const unpublished: Phase[] = [...running, 'blocked', 'paused'];
// Order is also the order of the issue controls. There is no build intake on an existing record.
const rules: Rule[] = [
  { command: 'approve', phases: ['awaiting_approval'] },
  { command: 'approve-amendment', phases: ['awaiting_amendment'], deliveryOnly: true },
  { command: 'reject-amendment', phases: ['awaiting_amendment'], deliveryOnly: true },
  { command: 'resume', phases: ['paused'], writer: true },
  { command: 'retry', phases: ['blocked'], writer: true },
  { command: 'pause', phases: running },
  { command: 'amend', phases: unpublished, deliveryOnly: true },
  { command: 'revise', phases: unpublished, specPhases: [...unpublished, 'pr_open'] },
  { command: 'propose-maintenance', phases: ['blocked'], writer: true, deliveryOnly: true },
  { command: 'cancel', phases: unpublished },
  { command: 'address', phases: ['pr_open'] },
];

export function authorize(kind: LifecycleKind, command: Operation, role: Role, phase: Phase): boolean {
  const rule = rules.find(item => item.command === command);
  if (!rule || !['delivery', 'spec_change', 'build'].includes(kind)) return false;
  const profile = profileFor(kind);
  if (role !== 'maintainer' && !(role === 'requester' && !profile.writerOnly && !rule.writer)) return false;
  if (!profile.amendments && (rule.deliveryOnly || ['amending', 'awaiting_amendment', 'integrating', 'maintaining'].includes(phase))) return false;
  if (profile.skipped.some(stage => stagePhases[stage] === phase)) return false;
  return (kind === 'spec_change' && rule.specPhases ? rule.specPhases : rule.phases).includes(phase);
}

export function pendingMaintenance(state: Lifecycle) {
  if (!profileFor(state.kind).amendments) return [];
  return state.recoveries?.filter(item => item.status === 'waiting_maintainer' && item.maintenance && !item.maintenancePr) ?? [];
}

function unsupported(operation: string): string | undefined {
  if (!rules.find(rule => rule.command === operation)?.deliveryOnly) return undefined;
  return operation === 'propose-maintenance' ? 'A human must repair the default branch. Maintenance is not supported.' :
    'Amendments are not supported. Use `/sdlc revise <feedback>`.';
}

export function usageRefusal(state: Lifecycle, command: Extract<Command, { kind: 'invalid' }>, policy: Policy, refusal: string): string {
  const { operation, reason } = command;
  const unavailable = state.kind && operation && unsupported(operation);
  if (unavailable) return unavailable;
  if (state.publishIntent || state.phase === 'pr_open' && !(policy.prFeedback && operation === 'address') &&
      !(state.spec && operation === 'revise')) {
    return refusal;
  }
  if (state.kind && !operation) return `Unknown \`/sdlc\` command. ${controls(state, policy)}`;
  return `${reason} Edited comments are not read, so post the corrected command in a new comment.`;
}

// Command arguments, immutable identities and live baseline checks are still verified at execution.
export function commandRefusal(state: Lifecycle, command: Operation, role: Role, policy: Policy, pull?: FeaturePull): string | undefined {
  const profile = profileFor(state.kind);
  const allowed = authorize(profile.kind, command, role, state.phase);
  if (command === 'build') return 'Command not valid in this phase.';
  if (profile.writerOnly && role !== 'maintainer') return 'Only repository maintainers can control a build.';
  if (role === 'other') return 'only the requester or a repository maintainer can control this lifecycle.';
  if (state.build && !('scope' in state.build) && command !== 'cancel' && command !== 'revise') {
    if (command === 'retry' && allowed && state.build.failure === 'spec_baseline_defect') return;
    return 'No frozen build. Use `/sdlc revise <feedback>`.';
  }
  const unavailable = !profile.amendments && unsupported(command);
  if (unavailable) return unavailable;
  if (state.publishIntent && command !== 'cancel') return 'Publication is incomplete. Wait for the controller to finish the pull request.';
  if (state.spec && state.prNumber && command === 'revise' && allowed) {
    if (pull && (!pull.owned || pull.headSha !== state.headSha || pull.disposition !== 'open')) {
      return 'Revision requires the original open spec PR at the controller head.';
    }
    return;
  }
  if (state.phase === 'pr_open' && command !== 'address') {
    return `The feature pull request #${state.prNumber} is open; manage this change through PR review.`;
  }
  if (command === 'address') {
    const refusal = feedbackRefusal(state, policy, pull);
    if (refusal) return refusal;
  }
  if (state.prFeedback && !['address', 'pause', 'resume', 'cancel', 'retry'].includes(command)) {
    return 'PR feedback cannot replace the published plan. Open a separate issue for new scope.';
  }
  if (command === 'pause' && state.phase === 'blocked') return 'A blocked lifecycle has no active work to pause';
  if (command === 'pause' && state.phase === 'paused') return 'Lifecycle is already paused';
  if (command === 'resume' || command === 'retry') {
    if (role !== 'maintainer') return 'Only maintainers can resume or retry execution';
    if (command === 'resume' && (!allowed || !state.resumePhase)) return 'Lifecycle is not paused';
    if (command === 'retry') {
      if (!allowed || !state.resumePhase) return 'Lifecycle is not blocked';
      if (state.amendment) return 'An amendment must complete before execution can resume';
      if (state.recoveries?.some(item => !['active', 'resolved'].includes(item.status) && !baselineRecheck(state, item) &&
          !(state.resumePhase === 'coding' && exhaustedFeedbackRepair(state, item)))) {
        return profile.amendments ? 'Recovery requires a changed remedy or an approved amendment; retry cannot change its authority'
          : 'Retry cannot change recovery authority. Use `/sdlc revise <feedback>`.';
      }
    }
  }
  if (command === 'approve' && (!allowed || !state.plan)) return 'There is no plan awaiting approval';
  if (command === 'amend' && (!state.plan || !state.approval)) return 'An intact approved plan is required';
  if (command === 'approve-amendment' || command === 'reject-amendment') {
    if (!state.amendment?.plan || state.amendment.status !== 'awaiting_approval') return 'There is no matching amendment awaiting approval';
    if (state.amendment.requiredMaintainer && role !== 'maintainer') return 'This amendment requires a maintainer';
  }
  if (command === 'propose-maintenance' && !pendingMaintenance(state).length) return 'Unknown or stale maintenance proposal';
  return allowed ? undefined : 'Command not valid in this phase.';
}

export function controls(state: Lifecycle, policy: Policy, pull?: FeaturePull): string {
  const commands: string[] = [];
  for (const { command } of rules) {
    if (commandRefusal(state, command, 'maintainer', policy, pull)) continue;
    if (command === 'approve' && state.build && 'scope' in state.build &&
        state.build.conflicts?.some(path => !state.plan?.policy?.mutableTests?.includes(path))) continue;
    const writer = !!commandRefusal(state, command, 'requester', policy, pull);
    if (command === 'propose-maintenance') {
      for (const item of pendingMaintenance(state)) commands.push(`\`/sdlc ${command} ${item.id} ${item.maintenance!.hash}\` (maintainer)`);
      continue;
    }
    const args = command === 'approve' ? ` v${state.plan!.version}` :
      command === 'approve-amendment' || command === 'reject-amendment' ? ` v${state.amendment!.version}` :
      command === 'amend' || command === 'revise' ? ' <feedback>' :
      command === 'address' ? ` r${(state.prFeedback?.round ?? 0) + 1}` : '';
    const suffix = command === 'address' ? ` on this issue (${writer ? 'maintainer' : 'requester or maintainer'})` :
      writer ? ' (maintainer)' : '';
    commands.push(`\`/sdlc ${command}${args}\`${suffix}`);
  }
  if (commands.length) return `${state.kind ? `Controls (${state.kind})` : 'Controls'}: ${commands.join(', ')}.`;
  if (state.phase === 'pr_open' && state.prFeedback && state.prFeedback.status !== 'done') {
    return 'The feedback round is active. No other `/sdlc` command is available now.';
  }
  if (state.phase === 'pr_open' && policy.prFeedback && !state.error) {
    const refusal = feedbackRefusal(state, policy, pull);
    if (refusal) return refusal;
  }
  return 'This lifecycle no longer accepts `/sdlc` commands. Continue through pull request review.';
}
