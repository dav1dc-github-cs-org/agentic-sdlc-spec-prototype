import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseIntakeEvent, policySchema, type Policy } from '../src/contracts.ts';
import { intakeDecision, labelPresence, refusalText, resolveSpecMode, type IntakeDecision } from '../src/intake.ts';
import { intakeWorkflow, targetSpecEnabled, type Target } from '../src/targets.ts';

const live = policySchema.parse(JSON.parse(readFileSync('.github/sdlc/policy.json', 'utf8')));
const withSpec = policySchema.parse({ ...live, spec: {} });
const delivery = live.label;
const build = withSpec.spec!.build.label;

// Spec mode is off in three ways: no `policy.spec`, a repository without the flag, and a target with `spec: false`.
const contexts = {
  'no policy.spec': { policy: live, qualifies: true },
  'repository does not qualify': { policy: withSpec, qualifies: false },
  'spec mode on': { policy: withSpec, qualifies: true },
} satisfies Record<string, { policy: Policy; qualifies: boolean }>;
type Context = keyof typeof contexts;

const start = (kind: 'delivery' | 'spec_change'): IntakeDecision => ({ action: 'start', kind });
const ignore: IntakeDecision = { action: 'ignore' };
const refuse: IntakeDecision = { action: 'refuse' };
// Without `policy.spec` the build label is not configured, so it carries no meaning and delivery works as before.
const rows: { labels: string[]; expected: Record<Context, IntakeDecision> }[] = [
  { labels: [], expected: { 'no policy.spec': ignore, 'repository does not qualify': ignore, 'spec mode on': ignore } },
  { labels: ['unrelated'], expected: { 'no policy.spec': ignore, 'repository does not qualify': ignore, 'spec mode on': ignore } },
  { labels: [delivery], expected: { 'no policy.spec': start('delivery'), 'repository does not qualify': start('delivery'),
    'spec mode on': start('spec_change') } },
  { labels: [build], expected: { 'no policy.spec': ignore, 'repository does not qualify': ignore, 'spec mode on': { action: 'build' } } },
  { labels: [delivery, build], expected: { 'no policy.spec': start('delivery'), 'repository does not qualify': refuse,
    'spec mode on': refuse } },
];

function event(label: string, labels: string[]) {
  return { action: 'labeled', label: { name: label }, sender: { login: 'maintainer', type: 'User' },
    issue: { number: 7, title: 'Feature', body: 'Requested behavior', user: { login: 'requester' }, labels: labels.map(name => ({ name })) } };
}
const intake = { issueNumber: 7, actor: 'maintainer', requester: 'requester', title: 'Feature', body: 'Requested behavior' };

test('one mapping turns the labels and spec mode into the lifecycle that intake starts', () => {
  for (const { labels, expected } of rows) {
    for (const [name, { policy, qualifies }] of Object.entries(contexts) as [Context, typeof contexts[Context]][]) {
      assert.deepEqual(intakeDecision(labelPresence(labels, policy), resolveSpecMode(policy, qualifies)), expected[name],
        `${labels.join('+') || 'no labels'} with ${name}`);
    }
  }
  assert.equal(resolveSpecMode(live, true), false);
  assert.equal(resolveSpecMode(withSpec, false), false);
  assert.equal(resolveSpecMode(withSpec, true), true);
  // Label names compare exactly, so a different case does not select a lifecycle.
  assert.deepEqual(labelPresence([delivery.toUpperCase(), build.toUpperCase()], withSpec), { delivery: false, build: false });
});

test('local events use the mapping: only an intake label that the mapping does not ignore reaches the controller', () => {
  for (const { labels, expected } of rows) {
    for (const [name, { policy, qualifies }] of Object.entries(contexts) as [Context, typeof contexts[Context]][]) {
      const specMode = resolveSpecMode(policy, qualifies);
      for (const label of labels) {
        const intakeLabel = labelPresence([label], policy);
        const result = parseIntakeEvent(event(label, labels), policy, specMode);
        const reaches = (intakeLabel.delivery || intakeLabel.build) && expected[name].action !== 'ignore';
        const snapshot = intakeLabel.build ? { ...intake, label } : intake;
        assert.deepEqual(result, reaches ? snapshot : undefined, `${label} on ${labels.join('+')} with ${name}`);
      }
    }
  }
  // A label that is not an intake label never starts anything, whatever else the issue carries.
  assert.equal(parseIntakeEvent(event('unrelated', [delivery, 'unrelated']), withSpec, true), undefined);
  const request = event(build, [build]);
  assert.equal(parseIntakeEvent({ ...request, sender: { login: 'maintainer', type: 'Bot' } }, withSpec, true), undefined);
  assert.equal(parseIntakeEvent({ ...request, action: 'unlabeled' }, withSpec, true), undefined);
  // The tolerant label list never rejects an event that the earlier parse accepted.
  const bare = { ...event(delivery, []), issue: { ...event(delivery, []).issue, labels: undefined } };
  assert.deepEqual(parseIntakeEvent(bare, withSpec, true), intake);
  assert.equal(parseIntakeEvent({ ...bare, action: 'unlabeled' }, withSpec, true), undefined);
  // The earlier signature keeps its delivery-only behavior.
  assert.deepEqual(parseIntakeEvent(event(delivery, [delivery, build]), delivery), intake);
  assert.equal(parseIntakeEvent(event(build, [build]), delivery), undefined);
});

test('a policy with equal delivery and build labels fails to parse', () => {
  for (const label of [delivery, delivery.toUpperCase(), ` ${delivery.toLowerCase()} `]) {
    const result = policySchema.safeParse({ ...live, spec: { build: { label } } });
    assert.equal(result.success, false, label);
    assert.deepEqual(result.error?.issues.map(item => [item.path.join('.'), item.message]),
      [['spec.build.label', 'Build and delivery labels must differ']]);
  }
  assert.equal(policySchema.parse({ ...live, spec: { build: { label: 'build-it' } } }).spec?.build.label, 'build-it');
});

test('the refusal names both labels and keeps the writer in control of the next label', () => {
  const text = refusalText(delivery, build);
  assert.ok(text.includes(`\`${delivery}\``) && text.includes(`\`${build}\``));
  assert.match(text, /started none/);
});

test('a target is spec-enabled only when its registry entry says so', () => {
  const entry: Target = { id: 42, repository: 'octo/app', enabled: true, activatedAt: '2026-09-01T00:00:00Z',
    intake: { workflow: intakeWorkflow, receiptRef: 'd'.repeat(40) } };
  assert.equal(targetSpecEnabled(entry), false);
  assert.equal(targetSpecEnabled({ ...entry, spec: false }), false);
  assert.equal(targetSpecEnabled({ ...entry, spec: true }), true);
});
