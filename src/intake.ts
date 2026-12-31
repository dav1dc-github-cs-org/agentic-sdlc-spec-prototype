import type { Policy } from './contracts.ts';

// What an issue's labels ask the controller to do. `build` is the build lifecycle, which the build intake task starts.
export type IntakeDecision =
  | { action: 'start'; kind: 'delivery' | 'spec_change' }
  | { action: 'build' }
  | { action: 'refuse' }
  | { action: 'ignore' };

// Which intake labels an issue carries. The build label exists only when the policy configures spec mode.
export interface LabelPresence { delivery: boolean; build: boolean }

export function labelPresence(names: Iterable<string>, policy: Policy): LabelPresence {
  const labels = new Set(names);
  return { delivery: labels.has(policy.label), build: policy.spec !== undefined && labels.has(policy.spec.build.label) };
}

// Spec mode needs the policy block and a repository that qualifies: the control repository, or a registered
// target whose registry entry has `spec: true`.
export function resolveSpecMode(policy: Policy, repositoryQualifies: boolean): boolean {
  return policy.spec !== undefined && repositoryQualifies;
}

// The one mapping from issue labels to the lifecycle that an intake starts. Local events, discovery, receipts and
// the controller all call it, so the kind never depends on the path that found the issue.
export function intakeDecision(present: LabelPresence, specMode: boolean): IntakeDecision {
  if (present.delivery && present.build) return { action: 'refuse' };
  if (present.delivery) return { action: 'start', kind: specMode ? 'spec_change' : 'delivery' };
  if (present.build && specMode) return { action: 'build' };
  return { action: 'ignore' };
}

export function refusalText(deliveryLabel: string, buildLabel: string): string {
  return `This issue has both the delivery label \`${deliveryLabel}\` and the build label \`${buildLabel}\`. ` +
    'One issue starts one kind of lifecycle, so the controller started none. ' +
    'Remove one label. Then a repository writer can apply the label of the lifecycle that you want again.';
}
