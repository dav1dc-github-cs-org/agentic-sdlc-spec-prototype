import type { Phase } from './domain.ts';
import type { LifecycleKind } from './lifecycle.ts';

export const stagePhases = {
  research: 'researching', decompose: 'decomposing', code: 'coding', scan: 'scanning', security: 'security',
  test: 'testing', validate: 'validating', document: 'documenting', review: 'reviewing',
  integrate: 'integrating', maintain: 'maintaining',
} as const satisfies Record<string, Phase>;
export type Stage = keyof typeof stagePhases;
export const stages = Object.keys(stagePhases) as Stage[];
const checkStages = ['scan', 'validate', 'integrate'] as const;
export type CheckStage = typeof checkStages[number];
export function isCheck(stage: string): stage is CheckStage {
  return checkStages.some(check => check === stage);
}

export function usagePersona(stage: Stage): string | null {
  return isCheck(stage) ? null : `sdlc-${stage}`;
}

const gates = ['scan', 'security', 'test', 'validate', 'document', 'review'] as const;
type Gate = typeof gates[number];
type Scanner = 'codeql' | 'audit' | 'secrets';
type Validation = 'tests' | 'spec-check' | 'traceability';

export interface Profile {
  kind: LifecycleKind;
  preflight: 'code' | 'spec' | 'snapshot-and-code';
  stages: readonly Stage[];
  skipped: readonly Gate[];
  agents: readonly Stage[];
  deterministic: readonly CheckStage[];
  synthesized: readonly Stage[];
  publication: readonly Gate[];
  scan: readonly Scanner[];
  validate: readonly Validation[];
  amendments: boolean;
  writerOnly: boolean;
}

function defineProfile(options: Omit<Profile, 'stages' | 'agents' | 'deterministic' | 'publication'>): Profile {
  const publication = gates.filter(stage => !options.skipped.includes(stage));
  const stages: Stage[] = ['research', 'decompose', 'code', ...publication];
  const agents = stages.filter(stage => !isCheck(stage) && !options.synthesized.includes(stage));
  const deterministic = stages.filter(isCheck);
  if (options.amendments) {
    agents.push('maintain');
    deterministic.push('integrate');
  }
  return { ...options, stages, agents, deterministic, publication };
}

const codeScanners = ['codeql', 'audit', 'secrets'] as const;
const profiles: Record<LifecycleKind, Profile> = {
  delivery: defineProfile({ kind: 'delivery', preflight: 'code', skipped: [], synthesized: [],
    scan: codeScanners, validate: ['tests'], amendments: true, writerOnly: false }),
  spec_change: defineProfile({ kind: 'spec_change', preflight: 'spec', skipped: ['security', 'test', 'document'],
    synthesized: ['decompose'], scan: ['secrets'], validate: ['spec-check'], amendments: false, writerOnly: false }),
  build: defineProfile({ kind: 'build', preflight: 'snapshot-and-code', skipped: [], synthesized: [],
    scan: codeScanners, validate: ['tests', 'traceability'], amendments: false, writerOnly: true }),
};
export const lifecycleKinds = Object.keys(profiles) as LifecycleKind[];

export function profileFor(kind: LifecycleKind = 'delivery'): Profile {
  return profiles[kind];
}

// A spec change always checks the default branch before research, because every later spec step relies on a valid
// spec set. `policy.preflight` still decides the baseline preflight of the other kinds and every dependency preflight.
export function runsBaselinePreflight(profile: Profile, enabled: boolean | undefined): boolean {
  return profile.preflight === 'spec' || enabled === true;
}

// The workflow aggregates matrix legs under one needs key. The controller also
// checks each selected leg by name before accepting a positive result.
export function checkJobs(profile: Profile, stage: CheckStage, target: boolean) {
  if (!profile.deterministic.includes(stage)) throw new Error('Unexpected check for registered profile');
  const required = target ? ['source', 'prepare'] : ['prepare'];
  const jobs = target ? ['source / source', 'prepare'] : ['prepare'];
  if (stage === 'scan') {
    if (profile.scan.includes('codeql')) required.push('codeql');
    required.push('security');
    jobs.push(...profile.scan);
  } else if (stage === 'validate') {
    required.push('tests');
    if (profile.validate.includes('traceability')) required.push('traceability');
    jobs.push(...profile.validate);
  } else if (!target) {
    required.push('integration');
    jobs.push('integration');
  }
  return { required, jobs };
}

export function stageForPhase(profile: Profile, phase: Phase): Stage | undefined {
  // The spec baseline check is the deterministic spec validation, so it never runs the code baseline scan.
  if (phase === 'preflighting') return profile.preflight === 'spec' ? 'validate' : 'scan';
  if (phase === 'triaging') return 'review';
  if (profile.amendments) {
    if (phase === 'amending') return 'research';
    if (phase === 'integrating') return 'integrate';
    if (phase === 'maintaining') return 'maintain';
  }
  return profile.stages.find(stage => stagePhases[stage] === phase && !profile.synthesized.includes(stage));
}

export function afterTasks(profile: Profile, ready: boolean, complete = true): Phase {
  return ready ? stagePhases.code : complete ? stagePhases[profile.publication[0]!] : 'blocked';
}

export function afterGate(profile: Profile, stage: Stage, changed: boolean, testPrepared: boolean): Phase {
  const index = profile.publication.findIndex(gate => gate === stage);
  if (index < 0) throw new Error('Stage is not a publication gate for this lifecycle');
  if (changed && (stage === 'test' || stage === 'document')) return stagePhases[profile.publication[0]!];
  // Test edits already prepared the new head. Documentation edits still need a fresh review.
  const next = profile.publication[index + 1];
  const gate = next === 'test' && testPrepared ? profile.publication[index + 2] : next;
  return gate ? stagePhases[gate] : 'publishing';
}
