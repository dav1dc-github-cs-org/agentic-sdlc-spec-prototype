import { createHash } from 'node:crypto';
import { unzipSync } from 'fflate';
import { z } from 'zod';
import { defaultBuildLabel, parseBuildCommentEvent, repositorySchema, shaSchema, type BuildCommentIntake, type Intake } from './contracts.ts';
import type { Controller } from './controller.ts';
import type { GitHub } from './github.ts';
import { intakeDecision, labelPresence, resolveSpecMode } from './intake.ts';
import { intakeWorkflow, receiptWorkflow, targetSpecEnabled, type Target } from './targets.ts';

export const receiptArtifact = 'sdlc-intake';
// Receipts older than the lookback are never accepted, which bounds both the scan window and replay exposure.
export const receiptLookbackMs = 24 * 60 * 60 * 1000;
// Run listings are eventually consistent, so the scan window trails the clock instead of jumping to it.
export const listingMarginMs = 60 * 60 * 1000;
export const artifactGraceMs = 15 * 60 * 1000;
export const maxInspectedRuns = 50;
const maxProcessedRuns = 1000;
const maxCommentRuns = 1000;
const maxRefusedAuthors = 1000;
const maxReceiptBytes = 1_000_000;
const maxCallerBytes = 64_000;
const buildFilter = " || github.event.label.name == '__BUILD_LABEL__'";
const commentTrigger = '  # __COMMENT_TRIGGER__\n';
const placeholders = ['__CONTROL_REPOSITORY__', '__RECEIPT_REF__', '__LABEL__', buildFilter, commentTrigger, '__COMMENT_FILTER__'] as const;
const safeLabel = /^[A-Za-z0-9](?:[A-Za-z0-9 ._:-]{0,48}[A-Za-z0-9])?$/;

const login = z.string().min(1).max(100);
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

const receiptBase = z.strictObject({
  action: z.string().max(50),
  repository: z.object({ id, fullName: repositorySchema }).strict(),
  issue: z.object({
    number: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    title: z.string().min(1).max(256).regex(/\S/),
    body: z.string().max(65536),
    author: login,
  }).strict(),
  sender: z.object({ login, type: z.string().max(50) }).strict(),
}).strict();
export const receiptSchema = z.union([
  receiptBase.extend({ schemaVersion: z.literal(1), label: z.string().max(100) }),
  receiptBase.extend({ schemaVersion: z.literal(2), kind: z.literal('label'), action: z.literal('labeled'), label: z.string().max(100) }),
  receiptBase.extend({ schemaVersion: z.literal(2), kind: z.literal('comment'), action: z.literal('created'),
    comment: z.strictObject({ id, author: login, createdAt: z.iso.datetime(), bodyHash: z.string().regex(/^[a-f0-9]{64}$/),
      body: z.string().max(65536).optional() }) }),
]);

export type Receipt = z.infer<typeof receiptSchema>;

const cursorSchema = z.object({
  schemaVersion: z.literal(1),
  targetId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  since: z.iso.datetime(),
  processed: z.array(z.number().int().positive().max(Number.MAX_SAFE_INTEGER)).max(maxProcessedRuns),
  commentRuns: z.array(z.strictObject({ id, createdAt: z.iso.datetime(), commentId: id.optional() })).max(maxCommentRuns).optional(),
  refused: z.array(z.strictObject({ author: login, before: z.iso.datetime() })).max(maxRefusedAuthors).optional(),
}).strict();

type Cursor = z.infer<typeof cursorSchema>;

export interface ReceiptOutcome {
  runId: number;
  issue?: number;
  outcome: 'accepted' | 'rejected' | 'ignored' | 'deferred' | 'failed';
  reason: string;
}

interface ReceiptRun {
  id: number;
  event: string;
  path: string;
  status: string | null;
  conclusion: string | null;
  run_attempt?: number;
  created_at: string;
  updated_at: string;
  head_sha: string;
  repository: { id: number };
  actor?: { login: string } | null;
  triggering_actor?: { login: string } | null;
  referenced_workflows?: { path: string; sha: string; ref?: string }[] | null;
}

type Verdict = { kind: 'accept'; intake: Intake } | { kind: 'comment'; receipt: Extract<Receipt, { kind: 'comment' }> }
  | { kind: 'reject'; reason: string } | { kind: 'ignore'; reason: string } | { kind: 'defer'; reason: string };

export function renderIntakeWorkflow(template: string, control: string, receiptRef: string, label: string,
  buildLabel: string | null = defaultBuildLabel, comments = false): string {
  repositorySchema.parse(control);
  shaSchema.parse(receiptRef);
  // The label is interpolated into a quoted workflow expression, so only characters that cannot escape it are allowed.
  if (!safeLabel.test(label) || buildLabel !== null && !safeLabel.test(buildLabel)) {
    throw new Error('The intake label cannot be rendered safely into a workflow');
  }
  if (placeholders.some(placeholder => !template.includes(placeholder))) throw new Error('The intake template is missing a placeholder');
  // Removing only the second condition reproduces the original single-label caller byte for byte.
  const source = buildLabel === null ? template.replace(buildFilter, '') : template;
  return source.replaceAll('__CONTROL_REPOSITORY__', control).replaceAll('__RECEIPT_REF__', receiptRef)
    .replaceAll('__LABEL__', label).replaceAll('__BUILD_LABEL__', buildLabel ?? '')
    .replace(commentTrigger, comments ? '  issue_comment:\n    types: [created]\n' : '')
    .replace('__COMMENT_FILTER__', comments ? " || (github.event_name == 'issue_comment' && !github.event.issue.pull_request && startsWith(github.event.comment.body, '/sdlc build') && contains(fromJSON('[\"OWNER\",\"MEMBER\",\"COLLABORATOR\"]'), github.event.comment.author_association))" : '');
}

export function decodeReceiptArchive(bytes: Uint8Array): Receipt {
  if (bytes.byteLength > maxReceiptBytes) throw new Error('Receipt artifact exceeds size limit');
  const files = unzipSync(bytes, { filter: file => file.name === 'receipt.json' && file.originalSize <= maxReceiptBytes });
  const receipt = files['receipt.json'];
  if (!receipt) throw new Error('Missing receipt.json');
  return receiptSchema.parse(JSON.parse(Buffer.from(receipt).toString('utf8')));
}

function missing(error: unknown): boolean {
  return error instanceof Error && 'status' in error && error.status === 404;
}

function cursorPath(target: Target): string {
  return `targets/${target.id}/intake.json`;
}

async function loadCursor(github: GitHub, target: Target): Promise<{ cursor: Cursor; version: string } | undefined> {
  try {
    const { data } = await github.controlApi.repos.getContent({ ...github.control, path: cursorPath(target), ref: github.policy.stateBranch });
    if (Array.isArray(data) || data.type !== 'file' || data.size > 1_000_000) throw new Error('Invalid intake cursor');
    const cursor = cursorSchema.parse(JSON.parse(Buffer.from(data.content, 'base64').toString('utf8')));
    if (cursor.targetId !== target.id) throw new Error('Intake cursor belongs to another target');
    return { cursor, version: data.sha };
  } catch (error) { if (missing(error)) return undefined; throw error; }
}

async function saveCursor(github: GitHub, target: Target, cursor: Cursor, version?: string): Promise<void> {
  const content = JSON.stringify(cursorSchema.parse(cursor), null, 2) + '\n';
  await github.ensureStateBranch();
  // The stored version makes this a compare-and-swap; a concurrent writer fails here instead of losing receipts.
  await github.controlApi.repos.createOrUpdateFileContents({ ...github.control, branch: github.policy.stateBranch,
    path: cursorPath(target), message: `SDLC ${target.id}: intake cursor`, content: Buffer.from(content).toString('base64'),
    ...(version ? { sha: version } : {}) });
}

// A fork-network or unmerged commit can be addressed through the control repository, so the pin must be on its default branch.
async function assertReceiptRef(github: GitHub, target: Target): Promise<void> {
  const head = await github.controlRevision();
  try {
    const { data } = await github.controlApi.repos.compareCommits({ ...github.control, base: target.intake.receiptRef, head: head.sha });
    if (data.status === 'ahead' || data.status === 'identical') return;
  } catch (error) { if (!missing(error)) throw error; }
  throw new Error(`Receipt pin ${target.intake.receiptRef} is not on the control default branch ${head.branch}`);
}

function screen(github: GitHub, target: Target, run: ReceiptRun): Verdict | undefined {
  const reject = (reason: string): Verdict => ({ kind: 'reject', reason });
  if (!['issues', 'issue_comment'].includes(run.event) || run.path !== intakeWorkflow || run.repository.id !== target.id) {
    return reject('not an intake run of this target');
  }
  // A skipped run is the template's own label filter, not an attack, so it is recorded without noise.
  if (run.conclusion === 'skipped') return { kind: 'ignore', reason: 'the event did not pass the caller filter' };
  if (run.run_attempt !== 1) return reject('re-run attempts are not receipts');
  if (Date.parse(run.created_at) < Date.parse(target.activatedAt)) return reject('the run predates target activation');
  if (run.conclusion !== 'success') return reject(`the run concluded ${run.conclusion ?? 'without a result'}`);
  const actor = run.actor?.login;
  if (!actor || run.triggering_actor?.login !== actor) return reject('the triggering actor differs from the event actor');
  const callee = `${github.control.owner}/${github.control.repo}/${receiptWorkflow}@${target.intake.receiptRef}`.toLowerCase();
  const references = run.referenced_workflows ?? [];
  if (references.length !== 1 || references[0]!.sha !== target.intake.receiptRef || references[0]!.path.toLowerCase() !== callee) {
    return reject('the run did not call the pinned receipt workflow');
  }
  return undefined;
}

type Caller = 'comment' | 'label' | 'legacy' | 'invalid';
async function matchCaller(github: GitHub, sha: string, expected: Record<Exclude<Caller, 'invalid'>, string>): Promise<Caller> {
  try {
    const { data } = await github.api.repos.getContent({ ...github.scope, path: intakeWorkflow, ref: sha });
    if (Array.isArray(data) || data.type !== 'file' || data.size > maxCallerBytes) return 'invalid';
    const caller = Buffer.from(data.content, 'base64').toString('utf8').replaceAll('\r\n', '\n');
    return caller === expected.comment ? 'comment' : caller === expected.label ? 'label' : caller === expected.legacy ? 'legacy' : 'invalid';
  } catch (error) { if (missing(error)) return 'invalid'; throw error; }
}

async function inspect(github: GitHub, target: Target, run: ReceiptRun, callers: Map<string, Caller>,
  expected: Record<Exclude<Caller, 'invalid'>, string>, now: number): Promise<Verdict> {
  const reject = (reason: string): Verdict => ({ kind: 'reject', reason });
  // The caller decides which callee runs and with what inputs, so only the exact rendered template is trusted.
  let caller = callers.get(run.head_sha);
  if (caller === undefined) {
    caller = await matchCaller(github, run.head_sha, expected);
    callers.set(run.head_sha, caller);
  }
  if (caller === 'invalid') return reject('the caller workflow differs from the rendered template');
  if (run.event === 'issue_comment' && caller !== 'comment') return reject('the caller does not support comment receipts');
  const artifacts = (await github.api.paginate(github.api.actions.listWorkflowRunArtifacts, {
    ...github.scope, run_id: run.id, per_page: 100,
  })).filter(artifact => artifact.name === receiptArtifact);
  if (!artifacts.length) {
    return now - Date.parse(run.updated_at) < artifactGraceMs
      ? { kind: 'defer', reason: 'the receipt artifact is not available yet' } : reject('the run produced no receipt artifact');
  }
  const artifact = artifacts[0]!;
  if (artifacts.length !== 1 || artifact.expired || artifact.size_in_bytes > maxReceiptBytes) {
    return reject('duplicate, expired, or oversized receipt artifact');
  }
  const response = await github.api.actions.downloadArtifact({ ...github.scope, artifact_id: artifact.id, archive_format: 'zip' });
  let receipt: Receipt;
  try { receipt = decodeReceiptArchive(new Uint8Array(response.data as ArrayBuffer)); }
  catch { return reject('the receipt artifact is malformed'); }
  if (receipt.repository.id !== target.id || receipt.repository.fullName.toLowerCase() !== target.repository.toLowerCase()) {
    return reject('the receipt is not for this target');
  }
  if (receipt.sender.type !== 'User' || receipt.sender.login.toLowerCase() !== run.actor!.login.toLowerCase()) {
    return reject('the receipt sender is not the human who triggered the run');
  }
  if ('comment' in receipt) {
    const at = Date.parse(receipt.comment.createdAt);
    if (run.event !== 'issue_comment' || receipt.comment.author.toLowerCase() !== receipt.sender.login.toLowerCase() ||
        at > Date.parse(run.created_at) || at < Math.max(Date.parse(target.activatedAt), now - receiptLookbackMs)) {
      return reject('the receipt is not a current comment creation event for this actor');
    }
    if (!resolveSpecMode(github.policy, targetSpecEnabled(target))) {
      return { kind: 'ignore', reason: 'the build command needs spec mode, which this target has not enabled' };
    }
    return { kind: 'comment', receipt };
  }
  if (caller === 'legacy' && receipt.label !== github.policy.label) return reject('the legacy caller supports only the delivery label');
  const present = labelPresence([receipt.label], github.policy);
  if (run.event !== 'issues' || receipt.action !== 'labeled' || !present.delivery && !present.build) {
    return reject('the receipt is not an intake-label event for this target');
  }
  // The same label mapping as local events. A receipt carries one label, so a conflict with the other label is found
  // when the controller reads the live issue.
  if (intakeDecision(present, resolveSpecMode(github.policy, targetSpecEnabled(target))).action === 'ignore') {
    return { kind: 'ignore', reason: 'the build label needs spec mode, which this target has not enabled' };
  }
  return { kind: 'accept', intake: { issueNumber: receipt.issue.number, actor: receipt.sender.login,
    ...(present.build ? { label: receipt.label } : {}),
    requester: receipt.issue.author, title: receipt.issue.title, body: receipt.issue.body } };
}

async function liveBuildComment(github: GitHub, receipt: Extract<Receipt, { kind: 'comment' }>): Promise<BuildCommentIntake | undefined> {
  try {
    const { data: comment } = await github.api.issues.getComment({ ...github.scope, comment_id: receipt.comment.id });
    if (comment.id !== receipt.comment.id || comment.created_at !== receipt.comment.createdAt ||
        comment.created_at !== comment.updated_at || !comment.node_id || typeof comment.body !== 'string' ||
        createHash('sha256').update(comment.body).digest('hex') !== receipt.comment.bodyHash) return undefined;
    const { node } = await github.api.graphql<{ node: { id: string; lastEditedAt: string | null } | null }>(`query($id: ID!) {
      node(id: $id) { ... on IssueComment { id lastEditedAt } }
    }`, { id: comment.node_id });
    if (node?.id !== comment.node_id || node.lastEditedAt !== null) return undefined;
    const { data: issue } = await github.api.issues.get({ ...github.scope, issue_number: receipt.issue.number });
    if (!issue.url || comment.issue_url !== issue.url || issue.number !== receipt.issue.number ||
        issue.user?.login?.toLowerCase() !== receipt.issue.author.toLowerCase()) return undefined;
    const parsed = parseBuildCommentEvent({ action: 'created', repository: { full_name: github.repository },
      sender: receipt.sender, issue, comment }, github.repository);
    if (parsed?.open && await github.canWrite(parsed.actor)) return parsed;
  } catch (error) { if (!missing(error)) throw error; }
  return undefined;
}

// Each authenticated receipt is evaluated once; the controller still rechecks the issue state and labeler's write access.
export async function pollReceipts(github: GitHub, controller: Pick<Controller, 'tick'>, target: Target,
  template: string, now = new Date()): Promise<ReceiptOutcome[]> {
  if (github.target?.id !== target.id) throw new Error('Receipt polling requires the adapter bound to this target');
  if (!target.enabled) return [];
  const control = `${github.control.owner}/${github.control.repo}`;
  const render = (buildLabel?: string | null, comments = false) =>
    renderIntakeWorkflow(template, control, target.intake.receiptRef, github.policy.label, buildLabel, comments);
  const expected = { comment: render(github.policy.spec?.build.label, true), label: render(github.policy.spec?.build.label), legacy: render(null) };
  const stored = await loadCursor(github, target);
  const cursor = stored?.cursor ?? { schemaVersion: 1, targetId: target.id, since: target.activatedAt, processed: [] };
  const clock = now.getTime();
  const since = Math.max(Date.parse(cursor.since), Date.parse(target.activatedAt), clock - receiptLookbackMs);
  const lists = await Promise.all(['issues', 'issue_comment'].map(event => github.api.paginate(github.api.actions.listWorkflowRuns, {
    ...github.scope, workflow_id: intakeWorkflow.split('/').pop()!, event,
    created: `>=${new Date(since).toISOString()}`, per_page: 100,
  })));
  const runs: ReceiptRun[] = lists.flat();
  const created = new Map(runs.map(run => [run.id, Date.parse(run.created_at)]));
  const processed = new Set(cursor.processed.filter(id => (created.get(id) ?? -Infinity) >= since));
  // Comment decisions have their own capacity and budget, so comment traffic cannot hold back label intake.
  const commentRuns = new Map((cursor.commentRuns ?? []).filter(run => Date.parse(run.createdAt) >= since)
    .map(run => [run.id, run]));
  const comments = new Set([...commentRuns.values()].flatMap(run => run.commentId === undefined ? [] : [run.commentId]));
  // One watermark per author: a refused command and every older command from that author stay refused after a
  // permission change, without one cursor entry per refused comment.
  const refused = new Map((cursor.refused ?? []).filter(entry => Date.parse(entry.before) >= clock - receiptLookbackMs)
    .map(entry => [entry.author.toLowerCase(), entry.before]));
  const waiting = new Set<string>();
  const callers = new Map<string, Caller>();
  const outcomes: ReceiptOutcome[] = [];
  let hold = clock - listingMarginMs;
  const inspected = { comment: 0, label: 0 };
  let pinned = false;
  let decided = false;
  let unsaved = false;
  const snapshot = (next: number): Cursor => {
    // Runs before the next window start are never listed again, so only receipts still inside it need remembering.
    const retained = [...processed].filter(id => (created.get(id) ?? -Infinity) >= next).sort((first, second) => first - second);
    const kept = [...commentRuns.values()].filter(entry => Date.parse(entry.createdAt) >= next)
      .sort((first, second) => first.id - second.id);
    const authors = [...refused].map(([author, before]) => ({ author, before }))
      .sort((first, second) => first.author.localeCompare(second.author));
    return { schemaVersion: 1, targetId: target.id, since: new Date(next).toISOString(), processed: retained,
      ...(kept.length ? { commentRuns: kept } : {}), ...(authors.length ? { refused: authors } : {}) };
  };
  try {
    for (const run of [...runs].sort((first, second) => first.id - second.id)) {
      const at = Date.parse(run.created_at);
      if (!Number.isFinite(at) || at < since || at > clock) continue;
      if (processed.has(run.id) || commentRuns.has(run.id)) continue;
      const comment = run.event === 'issue_comment';
      const author = run.actor?.login.toLowerCase() ?? '';
      const defer = (outcome: 'deferred' | 'failed', reason: string, issue?: number) => {
        hold = Math.min(hold, at);
        if (comment) waiting.add(author);
        outcomes.push({ runId: run.id, outcome, reason, ...(issue ? { issue } : {}) });
      };
      // Commands from one author are decided in order, so a later refusal cannot refuse an earlier pending command.
      if (comment && waiting.has(author)) { defer('deferred', 'an earlier comment receipt from this author is pending'); continue; }
      if (run.status !== 'completed') { defer('deferred', 'the receipt run has not completed'); continue; }
      let verdict = screen(github, target, run);
      if (!verdict) {
        if (comment ? commentRuns.size >= maxCommentRuns : processed.size >= maxProcessedRuns) {
          defer('deferred', 'the receipt cursor is full');
          continue;
        }
        const kind = comment ? 'comment' : 'label';
        if (inspected[kind] >= maxInspectedRuns) { defer('deferred', 'the receipt budget for this reconciliation is spent'); continue; }
        inspected[kind]++;
        if (!pinned) { await assertReceiptRef(github, target); pinned = true; }
        verdict = await inspect(github, target, run, callers, expected, clock);
      }
      if (verdict.kind === 'defer') { defer('deferred', verdict.reason); continue; }
      if (verdict.kind === 'reject' || verdict.kind === 'ignore') {
        if (comment && verdict.kind === 'reject' && commentRuns.size < maxCommentRuns) {
          commentRuns.set(run.id, { id: run.id, createdAt: run.created_at });
          decided = true;
        } else if (!comment && processed.size < maxProcessedRuns) {
          processed.add(run.id);
          decided = true;
        }
        outcomes.push({ runId: run.id, outcome: verdict.kind === 'ignore' ? 'ignored' : 'rejected', reason: verdict.reason });
        continue;
      }
      // The tick runs before the cursor records the receipt, so an interruption repeats an idempotent tick instead of losing intake.
      const issue = verdict.kind === 'comment' ? verdict.receipt.issue.number : verdict.intake.issueNumber;
      try {
        let outcome: ReceiptOutcome['outcome'] = 'accepted';
        let reason = 'authenticated intake receipt';
        if (verdict.kind === 'comment') {
          const comment = verdict.receipt.comment;
          const commentAuthor = comment.author.toLowerCase();
          const before = refused.get(commentAuthor);
          if (comments.has(comment.id)) {
            outcome = 'ignored';
            reason = 'the comment was already processed';
            commentRuns.set(run.id, { id: run.id, createdAt: run.created_at });
            decided = true;
          } else if (before !== undefined && Date.parse(comment.createdAt) <= Date.parse(before)) {
            // A permission change must not revive a command that already received a final refusal.
            outcome = 'rejected';
            reason = 'a command from this author at or after this comment was refused';
            commentRuns.set(run.id, { id: run.id, createdAt: run.created_at, commentId: comment.id });
            comments.add(comment.id);
            decided = true;
          } else if (before === undefined && refused.size >= maxRefusedAuthors) {
            defer('deferred', 'the refused-author record is full');
            continue;
          } else {
            const live = await liveBuildComment(github, verdict.receipt);
            if (!live) {
              outcome = 'rejected';
              reason = 'the live comment does not match an authorized build command';
              refused.set(commentAuthor, comment.createdAt);
              unsaved = true;
            } else {
              await controller.tick(issue, undefined, live);
              if (live.command.kind === 'invalid') {
                outcome = 'rejected';
                reason = 'the build command is invalid';
              }
            }
            commentRuns.set(run.id, { id: run.id, createdAt: run.created_at, commentId: comment.id });
            comments.add(comment.id);
            decided = true;
          }
        } else {
          await controller.tick(issue, verdict.intake);
          processed.add(run.id);
          decided = true;
        }
        outcomes.push({ runId: run.id, issue, outcome, reason });
      } catch (error) {
        defer('failed', error instanceof Error ? error.message : 'controller failure', issue);
      }
    }
  } catch (error) {
    // A failed pass still saves its final refusals, so a permission grant before the next pass cannot revive them.
    // This write keeps the window where it was. Only a hard stop of the runner can lose a pass's refusals.
    if (!unsaved) throw error;
    try { await saveCursor(github, target, snapshot(since), stored?.version); }
    catch (flush) { throw new AggregateError([error, flush], 'Receipt polling failed and its refusals were not saved'); }
    throw error;
  }
  const next = Math.max(since, hold);
  const updated = snapshot(next);
  // A decided receipt is always recorded, even when the window moves past it, so it is not inspected again.
  // An idle target only slides its window, so it is written at most once per margin rather than every reconciliation.
  const same = (first: unknown, second: unknown) => JSON.stringify(first ?? []) === JSON.stringify(second ?? []);
  if (!stored || decided || !same(updated.processed, stored.cursor.processed)
    || !same(updated.commentRuns, stored.cursor.commentRuns) || !same(updated.refused, stored.cursor.refused)
    || next - Date.parse(stored.cursor.since) >= listingMarginMs) {
    await saveCursor(github, target, updated, stored?.version);
  }
  return outcomes;
}
