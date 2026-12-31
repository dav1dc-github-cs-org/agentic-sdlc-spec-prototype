import { createHash } from 'node:crypto';
import type { BuildState, FrozenBuild, PlanPolicy, SpecProposal, SpecState } from './contracts.ts';

export type Phase =
  | 'researching' | 'awaiting_approval' | 'decomposing' | 'coding'
  | 'scanning' | 'security' | 'testing' | 'validating' | 'documenting' | 'reviewing' | 'publishing'
  | 'pr_open' | 'triaging' | 'merged' | 'blocked' | 'paused' | 'cancelled'
  | 'amending' | 'awaiting_amendment' | 'integrating' | 'preflighting' | 'maintaining';

export interface Plan {
  version: number;
  body: string;
  hash: string;
  policy?: PlanPolicy;
  specProposal?: SpecProposal;
  changeType?: SpecState['changeType'];
  fix?: SpecState['fix'];
  buildHash?: string;
}

export interface Approval {
  actor: string;
  commentId: number;
  planHash: string;
  specBinding?: string;
  at: string;
}

export type Command =
  | { kind: 'build'; name?: string }
  | { kind: 'approve'; version: number }
  | { kind: 'address'; round: number }
  | { kind: 'approve-amendment' | 'reject-amendment'; version: number }
  | { kind: 'amend'; feedback: string }
  | { kind: 'propose-maintenance'; recoveryId: string; hash: string }
  | { kind: 'revise'; feedback: string }
  | { kind: 'pause' | 'resume' | 'cancel' | 'retry' }
  | { kind: 'invalid'; reason: string; operation?: string };

// Fixed text only: a reply never repeats any part of the rejected comment.
// A release name becomes the Git tag `build/<name>`, so intake applies the full tag rule, not only the character set.
export const releaseNameRule = '1 to 40 letters, digits, dots, underscores or hyphens, with no `..`, no leading or trailing dot, ' +
  'and no `.lock` suffix';

export function validReleaseName(name: string): boolean {
  return /^[A-Za-z0-9._-]{1,40}$/.test(name) && !name.includes('..') &&
    !name.startsWith('.') && !name.endsWith('.') && !name.endsWith('.lock');
}

const commandUsage = new Map<string, string>([
  ['build', `\`/sdlc build\` accepts one optional name of ${releaseNameRule}.`],
  ['approve', '`/sdlc approve` needs a plan version and no other text, for example `/sdlc approve v1`.'],
  ['address', '`/sdlc address` needs the next feedback round and no other text, for example `/sdlc address r2`.'],
  ['approve-amendment', '`/sdlc approve-amendment` needs an amendment version and no other text, for example `/sdlc approve-amendment v2`.'],
  ['reject-amendment', '`/sdlc reject-amendment` needs an amendment version and no other text, for example `/sdlc reject-amendment v2`.'],
  ['amend', '`/sdlc amend` needs feedback text. Use `/sdlc amend <feedback>`.'],
  ['revise', '`/sdlc revise` needs feedback text. Use `/sdlc revise <feedback>`.'],
  ['propose-maintenance', '`/sdlc propose-maintenance` needs the recovery ID and the 64-character patch hash from the proposal comment, and no other text.'],
  ...(['pause', 'resume', 'cancel', 'retry'] as const).map(kind => [kind, `\`/sdlc ${kind}\` takes no other text.`] as const),
]);
const unknownCommand = 'Unknown `/sdlc` command. Use `/sdlc approve v<N>`, `/sdlc revise <feedback>`, `/sdlc amend <feedback>`, ' +
  '`/sdlc approve-amendment v<N>`, `/sdlc reject-amendment v<N>`, `/sdlc pause`, `/sdlc resume`, `/sdlc cancel`, ' +
  '`/sdlc retry`, `/sdlc address r<N>`, `/sdlc propose-maintenance <recovery-id> <patch-hash>`, or ' +
  '`/sdlc build [name]` on a new issue in the spec-enabled control repository.';

export function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .sort(([first], [second]) => first.localeCompare(second)).map(([key, entry]) => [key, ordered(entry)]));
  return value;
}

export function planHash(plan: Omit<Plan, 'hash'>): string {
  return digest({ version: plan.version, body: plan.body, ...(plan.policy ? { policy: ordered(plan.policy) } : {}),
    ...(plan.buildHash ? { buildHash: plan.buildHash } : {}),
    ...(plan.specProposal ? { specProposal: ordered(plan.specProposal) } : {}),
    ...(plan.changeType ? { changeType: plan.changeType } : {}), ...(plan.fix ? { fix: ordered(plan.fix) } : {}) });
}

// Grants become effective only after approval. The proposed paths are already part of the hashed plan policy.
export function buildHash({ grants: _grants, ...inputs }: FrozenBuild): string {
  return digest(ordered(inputs));
}

export function hasFrozenInputs(build?: BuildState): build is FrozenBuild & Required<Pick<FrozenBuild,
  'controlConstitutionHash' | 'requirements' | 'conflicts' | 'automatic' | 'removable' | 'planChanges'>> {
  return !!build && 'scope' in build && !!build.controlConstitutionHash && !!build.requirements &&
    !!build.conflicts && !!build.automatic && !!build.removable && !!build.planChanges;
}

export function matchesBuildPlan(build: FrozenBuild, plan: Plan): boolean {
  return hasFrozenInputs(build) && plan.buildHash === buildHash(build) && !!plan.policy?.requirements &&
    digest(ordered(plan.policy.requirements)) === digest(ordered(build.requirements));
}

export function makePlan(body: string, previousVersion: number, policy?: PlanPolicy, specProposal?: SpecProposal,
  request?: Pick<SpecState, 'changeType' | 'fix'>): Plan {
  const normalized = body.trim();
  if (!normalized || normalized.length > 24000) throw new Error('Invalid plan length');
  if (!Number.isSafeInteger(previousVersion) || previousVersion < 0 ||
      previousVersion >= Number.MAX_SAFE_INTEGER) throw new Error('Invalid plan version');
  const version = previousVersion + 1;
  const plan = { version, body: normalized, ...(policy ? { policy: structuredClone(policy) } : {}),
    ...(specProposal ? { specProposal: structuredClone(specProposal) } : {}),
    ...(request ? { changeType: request.changeType, ...(request.fix ? { fix: structuredClone(request.fix) } : {}) } : {}) };
  return { ...plan, hash: planHash(plan) };
}

export function resolveRequirement(id: string, allocation: SpecState['allocation']): string {
  if (!id.startsWith('NEW-')) return id;
  if (!allocation[id]) throw new Error('Unmapped requirement placeholder');
  return allocation[id];
}

export function parseCommand(body: string): Command | undefined {
  const text = body.trim();
  const build = /^\/sdlc build(?: ([A-Za-z0-9._-]{1,40}))?$/.exec(text);
  if (build && (!build[1] || validReleaseName(build[1]))) return build[1] ? { kind: 'build', name: build[1] } : { kind: 'build' };
  const maintenance = /^\/sdlc propose-maintenance (\d+-\d+) ([a-f0-9]{64})$/.exec(text);
  if (maintenance) return { kind: 'propose-maintenance', recoveryId: maintenance[1]!, hash: maintenance[2]! };
  const amendment = /^\/sdlc (approve-amendment|reject-amendment) v([1-9]\d*)$/.exec(text);
  if (amendment && Number.isSafeInteger(Number(amendment[2]))) return {
    kind: amendment[1] as 'approve-amendment' | 'reject-amendment', version: Number(amendment[2]),
  };
  const change = /^\/sdlc amend\s+([\s\S]+)$/.exec(text);
  if (change?.[1]?.trim()) return { kind: 'amend', feedback: change[1].trim() };
  const address = /^\/sdlc address r([1-9]\d*)$/.exec(text);
  if (address && Number.isSafeInteger(Number(address[1]))) return { kind: 'address', round: Number(address[1]) };
  const approval = /^\/sdlc approve v([1-9]\d*)$/.exec(text);
  if (approval && Number.isSafeInteger(Number(approval[1]))) {
    return { kind: 'approve', version: Number(approval[1]) };
  }
  const revision = /^\/sdlc revise\s+([\s\S]+)$/.exec(text);
  if (revision?.[1]?.trim()) return { kind: 'revise', feedback: revision[1].trim() };
  const control = /^\/sdlc (pause|resume|cancel|retry)$/.exec(text);
  if (control) return { kind: control[1] as 'pause' | 'resume' | 'cancel' | 'retry' };
  // Text that only mentions /sdlc stays an ordinary comment; a comment that starts with it is a failed command.
  if (!/^\/sdlc(?:\s|$)/.test(text)) return undefined;
  const operation = /^\/sdlc\s+(\S+)/.exec(text)?.[1] ?? '';
  const reason = commandUsage.get(operation);
  return reason ? { kind: 'invalid', operation, reason } : { kind: 'invalid', reason: unknownCommand };
}

export function approvePlan(input: {
  phase: Phase;
  plan: Plan | undefined;
  version: number;
  authorized: boolean;
  actor: string;
  commentId: number;
  at: string;
}): Approval {
  if (!input.authorized) throw new Error('Actor is not authorized to approve this plan');
  if (input.phase !== 'awaiting_approval' || !input.plan) {
    throw new Error('There is no plan awaiting approval');
  }
  if (input.plan.version !== input.version) throw new Error('Approval refers to a stale plan');
  if (input.plan.hash !== planHash(input.plan)) {
    throw new Error('Plan integrity check failed');
  }
  return {
    actor: input.actor,
    commentId: input.commentId,
    planHash: input.plan.hash,
    at: input.at,
  };
}