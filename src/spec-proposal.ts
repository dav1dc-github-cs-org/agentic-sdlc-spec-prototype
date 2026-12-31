import { maxFindingChars, specProposalSchema, withinSpecBudget, type Change, type Report, type SpecPolicy, type SpecProposal,
  type SpecState } from './contracts.ts';
import { makePlan, resolveRequirement } from './domain.ts';
import type { Lifecycle } from './lifecycle.ts';
import { changeRecordSchema, computeDelta, deriveRequirements, parseSpec, requirementBlocks, requirementHash, specFeature, validateSpecSet,
  type RequirementsByFeature } from './spec.ts';

type Delta = NonNullable<Report['specDelta']>;
type Allocation = SpecState['allocation'];
export interface ProposalBase {
  requirements: RequirementsByFeature;
  specs: Record<string, string>;
  featureCount: number;
}

export interface ProposalSnapshot extends ProposalBase {
  documents: Map<string, string>;
}

export class ProposalError extends Error {}
export const staleSpec = 'the spec changed since the plan; use /sdlc revise';

export function deltaTable(state: Lifecycle): string {
  const rows = state.plan!.specProposal!.map(({ id, op, baseHash, contentHash }) =>
    `| ${resolveRequirement(id, state.spec!.allocation)} | ${op} | ${baseHash ?? '-'} | ${contentHash ?? '-'} |`);
  return ['| ID | Operation | Base hash | Content hash |', '| --- | --- | --- | --- |', ...rows.sort()].join('\n');
}

// verifySpecWrite proves that the cumulative candidate implements exactly this approved delta.
export function changeRecord(state: Lifecycle, repository: string) {
  const { plan, approval, issueNumber } = state;
  const result = changeRecordSchema.safeParse({ issue: `https://github.com/${repository}/issues/${issueNumber}`,
    changeType: plan?.changeType, planHash: approval?.planHash, approver: approval?.actor, fix: plan?.fix?.classification });
  if (!result.success || !plan?.specProposal?.length) throw new ProposalError('invalid-change-record');
  const { issue, changeType, planHash, approver, fix } = result.data;
  const rationale = Array.from(plan.body.trim()).slice(0, 2000).join('');
  return { path: `specs/changes/issue-${issueNumber}.md`,
    content: `---\nissue: "${issue}"\nchangeType: ${changeType}\nplanHash: "${planHash}"\napprover: "${approver}"\n` +
      (fix ? `fix: ${fix}\n` : '') + `---\n\n# Change ${issueNumber}: ${state.request.split('\n')[0]}\n\n` +
      `## Rationale\n\n${rationale}\n\n## Delta\n\n${deltaTable(state)}\n` };
}

export function proposalFeatures(entries: Delta): string[] {
  return [...new Set(entries.map(entry => entry.feature))].sort();
}

// The preview predicts numbering without reserving it. Approval repeats this on the locked snapshot.
function projectIds(base: RequirementsByFeature, entries: Delta): Allocation {
  const highest = new Map<string, number>();
  const result: Allocation = {};
  const seen = new Set<string>();
  for (const { feature, id, op } of entries) {
    if (seen.has(id)) throw new ProposalError('duplicate-id');
    seen.add(id);
    if (op !== 'add') {
      if (!id.startsWith(`REQ-${feature}-`) || !base[feature]?.active[id]) throw new ProposalError('inactive-id');
      continue;
    }
    if (!id.startsWith('NEW-')) throw new ProposalError('invalid-placeholder');
    if (!highest.has(feature)) {
      const record = base[feature];
      const ids = [...Object.keys(record?.active ?? {}), ...Object.keys(record?.retired ?? {})];
      highest.set(feature, ids.reduce((max, key) => Math.max(max, Number(key.slice(-3))), 0));
    }
    const next = highest.get(feature)! + 1;
    if (next > 999) throw new ProposalError('id-exhausted');
    highest.set(feature, next);
    result[id] = `REQ-${feature}-${String(next).padStart(3, '0')}`;
  }
  return result;
}

function resolveEntry(entry: Delta[number], allocation: Allocation) {
  function substitute(value: string) {
    return value.replace(/\bNEW-[\w-]*/g, token => {
      if (!allocation[token]) throw new ProposalError('unmapped-placeholder');
      return allocation[token];
    });
  }
  const id = resolveRequirement(entry.id, allocation);
  const text = substitute(entry.text);
  const scenarios = entry.scenarios.map(({ given, when, then }) =>
    ({ given: substitute(given), when: substitute(when), then: substitute(then) }));
  return { id, text, scenarios, contentHash: requirementHash(text, scenarios) };
}

export function allocate(base: RequirementsByFeature, proposal: SpecProposal): Allocation {
  for (const entry of proposal) {
    if ((base[entry.feature]?.active[entry.id] ?? null) !== entry.baseHash) throw new ProposalError(staleSpec);
  }
  const allocation = projectIds(base, proposal);
  for (const entry of proposal) {
    if (resolveEntry(entry, allocation).contentHash !== (entry.op === 'retire' ? entry.baseHash : entry.contentHash)) {
      throw new ProposalError(staleSpec);
    }
  }
  return allocation;
}

function render({ id, text, scenarios }: ReturnType<typeof resolveEntry>): string {
  return `#### ${id}\n\n${text}\n\n` +
    scenarios.map(({ given, when, then }) => `- Given ${given}, When ${when}, Then ${then}\n`).join('') + '\n';
}

// A null block removes the published requirement. The original plan always retains its placeholders.
export function renderProposal(proposal: SpecProposal, allocation: Allocation) {
  return proposal.map(entry => {
    const resolved = resolveEntry(entry, allocation);
    if (entry.op !== 'retire' && resolved.contentHash !== entry.contentHash) throw new ProposalError('content-hash');
    return { feature: entry.feature, id: resolved.id, op: entry.op, block: entry.op === 'retire' ? null : render(resolved) };
  });
}

export function assertProposalBlocks(markdown: string, feature: string, blocks: ReturnType<typeof renderProposal>): Map<string, string> {
  const actual = requirementBlocks(markdown);
  for (const entry of blocks) {
    if (entry.feature === feature && (actual.get(entry.id) ?? null) !== entry.block) {
      throw new ProposalError(`Requirement block differs from approval: ${entry.id}`);
    }
  }
  return actual;
}

// Compare with the approved baseline, never with the last repair's requirements.json.
export function verifySpecWrite(base: ProposalBase, documents: ReadonlyMap<string, string>, proposal: SpecProposal,
  allocation: Allocation, limits: SpecPolicy): Change[] {
  const [problem] = validateSpecSet(documents, limits, { level: 'publication' });
  if (problem) throw new ProposalError(`${problem.rule} ${problem.path}:${problem.line}`);
  const blocks = renderProposal(proposal, allocation);
  const approvedIds = new Set(blocks.map(entry => entry.id));
  const features = proposalFeatures(proposal);
  const paths = new Map<string, string>();
  for (const [path, markdown] of documents) {
    if (!path.endsWith('/spec.md')) continue;
    const feature = specFeature(path)!;
    if (!features.includes(feature)) throw new ProposalError('unexpected-feature');
    paths.set(feature, path);
    const actual = assertProposalBlocks(markdown, feature, blocks);
    const previous = base.specs[feature];
    if (previous) {
      for (const [id, bytes] of requirementBlocks(previous)) {
        if (!approvedIds.has(id) && actual.get(id) !== bytes) {
          throw new ProposalError(`Unapproved requirement change: ${id}`);
        }
      }
    }
  }
  if (paths.size !== features.length) throw new ProposalError('missing-spec');
  const { added, modified, retired } = computeDelta(base.requirements, documents);
  const operations = { add: added, modify: modified, retire: retired };
  if (approvedIds.size !== proposal.length ||
      Object.keys(added).length + Object.keys(modified).length + Object.keys(retired).length !== proposal.length ||
      blocks.some(({ id, feature, op }, index) => {
        const { baseHash, contentHash } = proposal[index]!;
        return (base.requirements[feature]?.active[id] ?? null) !== baseHash ||
          operations[op][id] !== (op === 'retire' ? baseHash : contentHash);
      })) throw new ProposalError('Requirement delta differs from approval');
  const records = deriveRequirements(documents, base.requirements);
  const derived = features.map(feature => ({ path: paths.get(feature)!.replace(/spec\.md$/, 'requirements.json'),
    content: JSON.stringify(records[feature], null, 2) + '\n' }));
  const candidate = new Map(documents);
  for (const { path, content } of derived) candidate.set(path, content);
  const [error] = validateSpecSet(candidate, limits, { level: 'publication' });
  if (error) throw new ProposalError(`${error.rule} ${error.path}:${error.line}`);
  return derived;
}

// A reviewer can flag a bound block but cannot grant the writer permission to edit it.
export function classifyFindings(findings: NonNullable<Report['findings']>, documents: ReadonlyMap<string, string>,
  proposal: SpecProposal, allocation: Allocation) {
  const bound = new Set(proposal.flatMap(({ id }) => [id, resolveRequirement(id, allocation)]));
  const lineCount = (body: string) => body.split(/(?<=\n)|(?<=\r)(?!\n)/).length;
  const classified = findings.map(finding => {
    const { path, line, requirementIds, text } = finding;
    const body = documents.get(path);
    if (!body || line > lineCount(body)) throw new ProposalError('Invalid review location');
    const ids = [...requirementIds, ...(text.match(/\b(?:REQ-\d+-\d{3}|NEW-\d+)\b/g) ?? [])];
    const plan = path.endsWith('/plan.md');
    if (!plan) {
      const requirement = parseSpec(body).requirements.findLast(item => item.line <= line);
      if (requirement && line < requirement.line + lineCount(requirementBlocks(body).get(requirement.id)!)) {
        return { ...finding, target: 'bound_text' as const, requirementIds: [...new Set([...requirementIds, requirement.id])] };
      }
    }
    const target: typeof finding.target = finding.target === 'bound_text' || ids.some(id => bound.has(id)) ?
      'bound_text' : plan ? 'plan' : 'prose';
    return { ...finding, target };
  });
  if (!classified.some(item => item.target === 'bound_text') && JSON.stringify(classified).length > maxFindingChars) {
    throw new ProposalError('Review finding budget exceeded');
  }
  return classified;
}

export function checkFeatures(base: ProposalBase, features: string[], issue: number, limits: SpecPolicy): void {
  const created = String(issue).padStart(3, '0');
  const added = features.filter(feature => !base.requirements[feature]);
  if (added.length > 1 || added.some(feature => feature !== created)) throw new ProposalError('new-feature-number');
  if (features.includes(created) && base.requirements[created]) throw new ProposalError('duplicate-feature');
  if (base.featureCount + added.length > limits.maxFeatures || features.length > 50) throw new ProposalError('feature-count');
}

const specHeader = '# Feature Specification: Preview\n## User Scenarios & Testing\n' +
  '### User Story 1 - Preview (Priority: P1)\n### Edge Cases\n## Requirements\n### Functional Requirements\n\n';
const planPreview = '# Implementation Plan: Preview\n## Summary\n## Technical Context\n## Constitution Check\n## Project Structure\n';

export function prepareSpecPlan(report: Report, base: ProposalBase, issue: number, version: number, limits: SpecPolicy) {
  const { specDelta, changeType, fix, planPolicy } = report;
  if (!changeType || !specDelta?.length || (changeType === 'fix') !== !!fix) throw new ProposalError('missing-request-or-delta');
  const features = proposalFeatures(specDelta);
  checkFeatures(base, features, issue, limits);
  const preview = projectIds(base.requirements, specDelta);
  const ids = new Set(specDelta.map(entry => entry.id));
  const declared = planPolicy?.requirements?.map(item => item.id);
  for (const refs of [declared, fix?.requirementIds, ...planPolicy?.decisionGrants?.map(grant => grant.requirementIds) ?? []]) {
    if (refs && (new Set(refs).size !== refs.length || refs.some(id => !ids.has(id)))) throw new ProposalError('invalid-reference');
  }
  if (declared && declared.length !== ids.size) throw new ProposalError('incomplete-requirements');

  const files = new Map<string, string>();
  const previous = new Map<string, ReturnType<typeof parseSpec>['requirements'][number]>();
  for (const feature of features) {
    const directory = `specs/${feature}-preview/`;
    const published = base.specs[feature];
    if (published) for (const item of parseSpec(published).requirements) previous.set(item.id, item);
    files.set(directory + 'spec.md', specHeader);
    files.set(directory + 'plan.md', planPreview);
  }
  let regression = false;
  const proposal: SpecProposal = specDelta.map(entry => {
    const resolved = resolveEntry(entry, preview);
    const baseHash = base.requirements[entry.feature]?.active[entry.id] ?? null;
    if ([resolved.text, ...resolved.scenarios.flatMap(item => Object.values(item))].some(value => /[\r\n]/.test(value))) {
      throw new ProposalError('multiline-field');
    }
    const old = previous.get(entry.id);
    if (entry.op !== 'add' && old?.contentHash !== baseHash) throw new ProposalError('base-requirements');
    if (entry.op === 'modify' && resolved.contentHash === baseHash) throw new ProposalError('unchanged-requirement');
    if (entry.op === 'retire' && resolved.contentHash !== baseHash) throw new ProposalError('retirement-content');
    if (entry.op !== 'retire' && fix?.requirementIds.includes(entry.id)) {
      const before = new Set(old?.scenarios.map(item => requirementHash('', [item])));
      if (resolved.scenarios.some(item => !before.has(requirementHash('', [item])))) regression = true;
    }
    const path = `specs/${entry.feature}-preview/spec.md`;
    files.set(path, files.get(path)! + render(resolved));
    return { ...entry, baseHash, contentHash: entry.op === 'retire' ? null : resolved.contentHash };
  });
  for (const [path, body] of files) {
    if (path.endsWith('/spec.md')) files.set(path, body + '## Success Criteria\n### Measurable Outcomes\n');
  }
  const [problem] = validateSpecSet(files, limits, { level: 'publication' });
  if (problem) throw new ProposalError(`${problem.rule} ${problem.path}:${problem.line}`);
  for (const feature of features) {
    const parsed = parseSpec(files.get(`specs/${feature}-preview/spec.md`)!).requirements;
    const expected = proposal.filter(item => item.feature === feature);
    if (parsed.length !== expected.length || expected.some((entry, index) => {
      const actual = parsed[index]!;
      return actual.id !== resolveRequirement(entry.id, preview) || actual.contentHash !== (entry.contentHash ?? entry.baseHash);
    })) throw new ProposalError('ambiguous-block');
  }
  if (fix && !regression) throw new ProposalError('missing-regression-scenario');
  const spec: SpecState = { changeType, features, allocation: {}, ...(fix ? { fix } : {}) };
  const plan = makePlan(report.plan ?? '', version, planPolicy, specProposalSchema.parse(proposal), spec);
  if (!withinSpecBudget({ spec, plan }, limits)) throw new ProposalError('proposal-budget');
  return { plan, spec };
}
