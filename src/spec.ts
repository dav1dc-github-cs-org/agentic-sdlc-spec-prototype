import { createHash } from 'node:crypto';
import { createScanner, SyntaxKind } from 'typescript/unstable/ast';
import { z } from 'zod';
import { isSafePath } from './changes.ts';
import { buildStateSchema, featureSchema, requirementIdSchema, sortedUnique, type SpecPolicy } from './contracts.ts';

export type SpecFiles = ReadonlyMap<string, string | { content: string; mode: string }>;
export const constitutionPath = '.specify/memory/constitution.md';
export const buildManifestPath = '.sdlc/build-manifest.json';
export const maxSpecFiles = 10_000;

const numberPattern = '(?:00[1-9]|0[1-9]\\d|[1-9]\\d{2,})';
const idPattern = `REQ-${numberPattern}-(?!000)\\d{3}`;
const requirementId = new RegExp(`^${idPattern}$`);
const featurePath = new RegExp(`^specs/((${numberPattern})-[a-z0-9]+(?:-[a-z0-9]+)*)/(.+)$`);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const hashes = z.record(z.string().regex(requirementId), hash);

export const requirementsSchema = z.strictObject({
  active: hashes, bodyHash: hash, planHash: hash, retired: hashes,
}).refine(({ active, retired }) => Object.keys(active).every(id => !(id in retired)), 'Retired requirement is active')
  .refine(({ active, retired }) => new Set([...Object.keys(active), ...Object.keys(retired)]
    .map(id => id.split('-')[1])).size <= 1, 'Mixed features');
export type Requirements = z.infer<typeof requirementsSchema>;
export type RequirementsByFeature = Record<string, Requirements>;

export const buildManifestSchema = buildStateSchema.pick({ specSha: true, specHash: true, name: true, scope: true }).extend({
  planHash: hash,
  built: z.record(requirementIdSchema.build, hash),
  features: z.record(featureSchema, z.strictObject({ bodyHash: hash, planHash: hash })),
  toolVersions: z.record(z.string().min(1), z.string().min(1)),
  trace: z.record(requirementIdSchema.build, z.array(z.string().max(240).refine(isSafePath)).refine(sortedUnique)),
});
export type BuildManifest = z.infer<typeof buildManifestSchema>;

export const changeRecordSchema = z.strictObject({
  issue: z.string().regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/[1-9]\d*$/),
  changeType: z.enum(['feature', 'fix']),
  planHash: hash,
  approver: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,38}$/),
  fix: z.enum(['spec_gap', 'spec_defect', 'implementation_defect']).optional(),
}).refine(record => (record.changeType === 'fix') === (record.fix !== undefined), 'Only a fix needs a classification');

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const field = (text: string) => text.normalize('NFC').trim().replace(/\s+/gu, ' ');
const linesOf = (text: string) => text.normalize('NFC').split(/\r\n?|\n/).map(line => {
  let end = line.length;
  while (end && (line[end - 1] === ' ' || line[end - 1] === '\t')) end--;
  return line.slice(0, end);
});
function documentHash(lines: string[]) {
  while (lines.at(-1) === '') lines.pop();
  return sha256(lines.join('\n') + '\n');
}

export interface Scenario { given: string; when: string; then: string }
export function requirementHash(text: string, scenarios: readonly Scenario[]): string {
  return sha256(JSON.stringify({
    scenarios: scenarios.map(({ given, when, then }) => ({ given: field(given), then: field(then), when: field(when) })),
    text: field(text),
  }));
}

interface Diagnostic { rule: string; line: number }
export interface SpecIssue extends Diagnostic { path: string }
// The spec check reports these rules when it cannot read its inputs, so they say nothing about the checked branch.
export const specInputRules: ReadonlySet<string> = new Set(['arguments', 'policy', 'read-error', 'write-error', 'git-read',
  'base-unavailable']);
export function specIssue(rule: string, path: string, line = 1): SpecIssue {
  return { rule, path: path.slice(0, 240).replace(/[^\w./-]/g, '?'), line };
}
interface Requirement { id: string; text: string; scenarios: Scenario[]; contentHash: string; line: number }
const story = /^### User Story ([1-9]\d*) - (\S.*) \(Priority: P([1-9]\d*)\)$/;
const specSections = [/^# Feature Specification: (\S.*)$/, '## User Scenarios & Testing', story, '### Edge Cases',
  '## Requirements', '### Functional Requirements', '### Key Entities', '## Success Criteria', '### Measurable Outcomes',
  '## Assumptions'];
const planSections = [/^# Implementation Plan: (\S.*)$/, '## Summary', '## Technical Context',
  '## Constitution Check', '## Project Structure', '## Complexity Tracking'];
const optional = new Set(['### Key Entities', '## Assumptions', '## Complexity Tracking']);
const marker = /\[NEEDS CLARIFICATION(?::[^[\]\r\n]*)?\]/g;
const forbidden = /[\0\p{Bidi_Control}\u180e\u200b-\u200d\u2060-\u2064\ufeff]/u;

// A heading inside a fenced example cannot satisfy a required section.
function headings(lines: string[]) {
  const result: number[] = [];
  let fence = '';
  for (const [i, line] of lines.entries()) {
    if (fence) {
      if (line.trim().startsWith(fence) && /^(`+|~+)$/.test(line.trim())) fence = '';
      continue;
    }
    fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1] ?? '';
    if (/^#{1,4}(?:\s|$)/.test(line)) result.push(i);
  }
  return result;
}

function checkSections(lines: string[], indices: number[], sections: (string | RegExp)[], issues: Diagnostic[]) {
  let next = 0;
  for (const i of indices) {
    const line = lines[i]!;
    if (line.startsWith('#### ') && sections === specSections) continue;
    if (story.test(line) && sections[next - 1] === story) continue;
    while (typeof sections[next] === 'string' && optional.has(String(sections[next])) && sections[next] !== line) next++;
    const expected = sections[next];
    if (typeof expected === 'string' ? expected === line : expected?.test(line)) next++;
    else issues.push({ rule: 'section-order', line: i + 1 });
  }
  if (sections.slice(next).some(section => !optional.has(String(section)))) issues.push({ rule: 'missing-section', line: 1 });
}

function scenario(line: string): Scenario | undefined {
  if (!line.startsWith('- Given ')) return;
  const whenAt = line.indexOf(', When ', 8);
  const thenAt = line.indexOf(', Then ', whenAt + 7);
  if (whenAt < 0 || thenAt < 0) return;
  const given = line.slice(8, whenAt).trim();
  const when = line.slice(whenAt + 7, thenAt).trim();
  const then = line.slice(thenAt + 7).trim();
  if (given && when && then) return { given, when, then };
}

const scenarioLine = /^\s*(?:(?:[-*+]|\d+[.)])\s+\**Given\b|Given .*, When )/i;
function parseRequirement(id: string, lines: string[], line: number, issues: Diagnostic[]): Requirement {
  const paragraph: string[] = [];
  const scenarios: Scenario[] = [];
  let ended = false;
  for (const [offset, raw] of lines.entries()) {
    if (!raw) {
      if (paragraph.length) ended = true;
    } else if (scenarioLine.test(raw) || ended) {
      ended = true;
      const parsed = scenario(raw);
      if (parsed) scenarios.push(parsed);
      else issues.push({ rule: 'invalid-scenario', line: line + offset + 1 });
    } else {
      if (/^\s|^[-*+]\s|^#/.test(raw)) issues.push({ rule: 'invalid-paragraph', line: line + offset + 1 });
      paragraph.push(raw.trim());
    }
  }
  const text = paragraph.join(' ').trim();
  if (!text) issues.push({ rule: 'missing-text', line });
  if (!scenarios.length) issues.push({ rule: 'missing-scenario', line });
  return { id, text, scenarios, contentHash: requirementHash(text, scenarios), line };
}

export function parseSpec(markdown: string) {
  const lines = linesOf(markdown);
  const indices = headings(lines);
  const issues: Diagnostic[] = [];
  checkSections(lines, indices, specSections, issues);
  const requirements: Requirement[] = [];
  const ids = new Set<string>();
  const stories = [];
  const clarifications = [];
  let title = '';
  let successCriteria = '';
  const body: string[] = [];
  let section = '';
  let cursor = 0;
  function keepBody(end: number) {
    for (; cursor < end; cursor++) {
      const line = lines[cursor]!;
      if (scenarioLine.test(line)) issues.push({ rule: 'unlinked-scenario', line: cursor + 1 });
      if (/^\s*#{1,6}\s*REQ-/.test(line)) issues.push({ rule: 'invalid-id', line: cursor + 1 });
      body.push(line);
    }
  }
  for (const [index, start] of indices.entries()) {
    const heading = lines[start]!;
    const end = indices[index + 1] ?? lines.length;
    const match = story.exec(heading);
    if (heading.startsWith('#### ')) {
      const id = heading.slice(5);
      const line = start + 1;
      if (section !== '### Functional Requirements') issues.push({ rule: 'unlinked-requirement', line });
      if (!requirementId.test(id)) issues.push({ rule: 'invalid-id', line });
      if (ids.has(id)) issues.push({ rule: 'duplicate-id', line });
      ids.add(id);
      requirements.push(parseRequirement(id, lines.slice(start + 1, end), line, issues));
      keepBody(start);
      cursor = end;
    } else {
      section = heading;
      if (heading === '### Functional Requirements' && lines.slice(start + 1, end).some(line => line.trim())) {
        issues.push({ rule: 'unlinked-requirement', line: start + 2 });
      }
      if (heading.startsWith('# Feature Specification: ')) title = heading.slice('# Feature Specification: '.length);
      if (match) stories.push({ number: Number(match[1]), title: match[2]!, priority: Number(match[3]),
        text: lines.slice(start + 1, end).join('\n').trim() });
      if (heading === '### Measurable Outcomes') successCriteria = lines.slice(start + 1, end).join('\n').trim();
    }
  }
  keepBody(lines.length);
  for (const [i, line] of lines.entries()) {
    for (const m of line.matchAll(marker)) clarifications.push({ line: i + 1, column: m.index + 1 });
  }
  return { title, stories, requirements, successCriteria, clarifications, bodyHash: documentHash(body), issues };
}

// Use the parser's section boundaries, but retain the original line endings and trailing whitespace.
export function requirementBlocks(markdown: string): Map<string, string> {
  const parsed = parseSpec(markdown);
  if (parsed.issues.length || parsed.clarifications.length) throw new Error('Invalid requirement document');
  const lines = markdown.split(/(?<=\n)|(?<=\r)(?!\n)/);
  const indices = headings(linesOf(markdown));
  const ends = new Map(indices.map((start, i) => [start, indices[i + 1]]));
  return new Map(parsed.requirements.map(({ id, line }) => [id, lines.slice(line - 1, ends.get(line - 1)).join('')]));
}

const specDocuments = ['spec.md', 'plan.md', 'research.md', 'data-model.md', 'quickstart.md'];
const contractExtensions = ['md', 'json', 'yaml', 'yml'];
const contractFile = new RegExp(`^contracts/[\\w./-]+\\.(?:${contractExtensions.join('|')})$`);
export const specArtifactPatterns = [...specDocuments, ...contractExtensions.map(ext => `contracts/**/*.${ext}`)];

export function specFeature(path: string): string | undefined {
  return featurePath.exec(path)?.[2];
}

export function isSpecArtifact(path: string): boolean {
  const file = featurePath.exec(path)?.[3];
  if (!file) return false;
  if (specDocuments.includes(file)) return true;
  return contractFile.test(file) &&
    !file.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git');
}

function content(files: SpecFiles, path: string) {
  const file = files.get(path);
  return typeof file === 'string' ? file : file?.content;
}

// Supply only the specs/ subtree. Derived file equality is a separate check:
// a proposal can be validated before its requirements.json has been written.
export function validateSpecSet(files: SpecFiles, policy: SpecPolicy,
  options: { level?: 'draft' | 'publication'; retiredIds?: ReadonlySet<string> } = {}): SpecIssue[] {
  // Bound the work even when all entries are empty. Do not sort an unbounded input.
  if (files.size > maxSpecFiles) return [{ rule: 'file-count', path: 'specs/', line: 1 }];
  let bytes = 0;
  for (const file of files.values()) {
    bytes += Buffer.byteLength(typeof file === 'string' ? file : file.content);
    if (bytes > policy.maxSpecBytes) return [{ rule: 'spec-bytes', path: 'specs/', line: 1 }];
  }
  const issues: SpecIssue[] = [];
  function report(path: string, rule: string, line = 1) {
    if (issues.length < 50) issues.push(specIssue(rule, path, line));
  }
  const features = new Map<string, string>();
  for (const path of [...files.keys()].sort()) {
    const file = files.get(path)!;
    if (typeof file !== 'string' && file.mode !== '100644') report(path, 'file-mode');
    const text = content(files, path)!;
    if (/\p{Surrogate}/u.test(text)) report(path, 'invalid-utf8');
    const bad = text.search(forbidden);
    if (bad >= 0) report(path, 'forbidden-character', text.slice(0, bad).split(/\r\n?|\n/).length);
    if (options.level === 'publication') {
      const at = text.search(marker);
      if (at >= 0) report(path, 'clarification', text.slice(0, at).split(/\r\n?|\n/).length);
    }
    // Git cannot retain the empty directory before the first target feature.
    if (path === 'specs/.gitkeep' && text === '') continue;
    if (/^specs\/changes\/issue-[1-9]\d*\.md$/.test(path)) continue;
    const match = featurePath.exec(path);
    if (!match) {
      report(path, 'layout');
      continue;
    }
    const directory = match[1]!;
    const feature = match[2]!;
    if (features.has(feature) && features.get(feature) !== directory) report(path, 'duplicate-feature');
    else features.set(feature, directory);
    if (match[3] !== 'requirements.json' && !isSpecArtifact(path)) report(path, 'artifact');
  }
  if (features.size > policy.maxFeatures) report('specs/', 'feature-count');
  let count = 0;
  for (const [feature, directory] of features) {
    const path = `specs/${directory}/spec.md`;
    const planPath = `specs/${directory}/plan.md`;
    const spec = content(files, path);
    const plan = content(files, planPath);
    const ids = new Set<string>();
    if (spec === undefined) report(path, 'missing-spec');
    else {
      const parsed = parseSpec(spec);
      for (const issue of parsed.issues) report(path, issue.rule, issue.line);
      for (const { id, text, line } of parsed.requirements) {
        if (!id.startsWith(`REQ-${feature}-`)) report(path, 'wrong-feature', line);
        if (options.retiredIds?.has(id)) report(path, 'retired-id', line);
        if (text.length > policy.maxRequirementChars) report(path, 'requirement-length', line);
        ids.add(id);
        count++;
      }
    }
    if (plan === undefined) report(planPath, 'missing-plan');
    else {
      const lines = linesOf(plan);
      const errors: Diagnostic[] = [];
      checkSections(lines, headings(lines), planSections, errors);
      for (const issue of errors) report(planPath, issue.rule, issue.line);
      for (const [i, line] of lines.entries()) {
        for (const [id] of line.matchAll(/\bREQ-[\w-]+/g)) {
          if (!ids.has(id)) report(planPath, 'unknown-reference', i + 1);
        }
      }
    }
  }
  if (count > policy.maxRequirements) report('specs/', 'requirement-count');
  return issues;
}

function ordered(values: Record<string, string>) {
  return Object.fromEntries(Object.keys(values).sort().map(id => [id, values[id]!]));
}

// The source is spec.md and plan.md. Never trust a candidate requirements.json
// as the predecessor: the caller supplies the previously published records.
export function deriveRequirements(files: SpecFiles, previous: RequirementsByFeature = {}): RequirementsByFeature {
  const result: RequirementsByFeature = {};
  for (const path of [...files.keys()].sort()) {
    const match = featurePath.exec(path);
    if (match?.[3] !== 'spec.md') continue;
    const feature = match[2]!;
    const plan = content(files, `specs/${match[1]}/plan.md`);
    if (result[feature] || plan === undefined) throw new Error('Duplicate feature or missing plan');
    const parsed = parseSpec(content(files, path)!);
    if (parsed.issues.length) throw new Error(`Invalid spec: ${parsed.issues[0]!.rule}`);
    const base = previous[feature];
    const retired = { ...base?.retired };
    const active: Record<string, string> = {};
    for (const { id, contentHash } of parsed.requirements) {
      if (!id.startsWith(`REQ-${feature}-`)) throw new Error('Requirement belongs to another feature');
      if (id in retired) throw new Error('Retired requirement is active');
      active[id] = contentHash;
    }
    for (const [id, digest] of Object.entries(base?.active ?? {})) {
      if (!(id in active)) retired[id] = digest;
    }
    result[feature] = { active: ordered(active), bodyHash: parsed.bodyHash,
      planHash: documentHash(linesOf(plan)), retired: ordered(retired) };
  }
  if (Object.keys(previous).some(feature => !result[feature])) throw new Error('Missing published feature');
  return result;
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text); }
  catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

// The caller supplies the published records separately. Only spec.md and
// plan.md determine new hashes, even when the candidate has a derived file.
export function checkSpecSnapshot(files: SpecFiles, policy: SpecPolicy, options: {
  base?: SpecFiles; level?: 'draft' | 'publication'; derive?: boolean;
} = {}) {
  const derived = new Map<string, string>();
  const fail = (rule: string, path: string) => ({ issues: [specIssue(rule, path)], derived });
  if (!files.has(constitutionPath)) return fail('missing-constitution', constitutionPath);
  const manifest = content(files, buildManifestPath);
  if (manifest !== undefined && !buildManifestSchema.safeParse(parseJson(manifest)).success) {
    return fail('manifest-schema', buildManifestPath);
  }

  const previous: RequirementsByFeature = {};
  const retiredIds = new Set<string>();
  const publishedPaths = new Map<string, string>();
  for (const [path, file] of options.base ?? []) {
    const match = featurePath.exec(path);
    if (match?.[3] !== 'requirements.json') continue;
    const feature = match[2]!;
    const result = requirementsSchema.safeParse(parseJson(typeof file === 'string' ? file : file.content));
    if (!result.success || previous[feature] || typeof file !== 'string' && file.mode !== '100644' ||
        [...Object.keys(result.data.active), ...Object.keys(result.data.retired)].some(id => !id.startsWith(`REQ-${feature}-`))) {
      return fail('base-requirements', path);
    }
    previous[feature] = result.data;
    publishedPaths.set(feature, path);
    for (const id of Object.keys(result.data.retired)) retiredIds.add(id);
  }

  const specs = new Map([...files].filter(([path]) => path.startsWith('specs/')));
  const issues = validateSpecSet(specs, policy, { level: options.level ?? 'publication', retiredIds });
  if (issues.length) return { issues, derived };
  const paths = new Map<string, string>();
  for (const path of specs.keys()) {
    const match = featurePath.exec(path);
    if (match?.[3] === 'spec.md') paths.set(match[2]!, `specs/${match[1]}/requirements.json`);
  }
  for (const [feature, path] of publishedPaths) {
    if (!paths.has(feature)) return fail('missing-published-feature', path);
  }
  const expected = deriveRequirements(specs, previous);
  for (const [feature, path] of paths) {
    const record = expected[feature]!;
    const bytes = JSON.stringify(record, null, 2) + '\n';
    const actual = content(specs, path);
    if (actual === bytes) continue;
    if (!options.derive) {
      if (actual === undefined) return fail('missing-requirements', path);
      const candidate = requirementsSchema.safeParse(parseJson(actual));
      if (candidate.success && Object.entries(record.retired).some(([id, value]) => candidate.data.retired[id] !== value)) {
        return fail('tombstone', path);
      }
      return fail('stale-requirements', path);
    }
    derived.set(path, bytes);
    specs.set(path, bytes);
  }
  // New records count towards the same limits as already committed files.
  if (derived.size) {
    const errors = validateSpecSet(specs, policy, { level: options.level });
    if (errors.length) return { issues: errors, derived: new Map<string, string>() };
  }
  return { issues, derived };
}

export function computeDelta(base: RequirementsByFeature, candidateFiles: SpecFiles) {
  const candidate = deriveRequirements(candidateFiles, base);
  const added: Record<string, string> = {};
  const modified: Record<string, string> = {};
  const retired: Record<string, string> = {};
  const touchedFeatures: string[] = [];
  const planChanged: string[] = [];
  const bodyChanged: string[] = [];
  for (const feature of Object.keys(candidate).sort()) {
    const before = base[feature];
    const after = candidate[feature]!;
    let touched = false;
    for (const [id, digest] of Object.entries(after.active)) {
      const old = before?.active[id];
      if (old === digest) continue;
      if (old) modified[id] = digest;
      else added[id] = digest;
      touched = true;
    }
    for (const [id, digest] of Object.entries(after.retired)) {
      if (before?.active[id]) {
        retired[id] = digest;
        touched = true;
      }
    }
    const plan = after.planHash !== before?.planHash;
    const body = after.bodyHash !== before?.bodyHash;
    if (plan) planChanged.push(feature);
    if (body) bodyChanged.push(feature);
    if (touched || plan || body) touchedFeatures.push(feature);
  }
  return { added, modified, retired, touchedFeatures, planChanged, bodyChanged };
}

export function specHash(byFeature: RequirementsByFeature): string {
  // JSON.stringify alone reorders integer-like keys (e.g. "100" before "012").
  const entries = Object.keys(byFeature).sort().map(feature => {
    const { active, bodyHash, planHash, retired } = byFeature[feature]!;
    const record = { active: ordered(active), bodyHash, planHash, retired: ordered(retired) };
    return `${JSON.stringify(feature)}:${JSON.stringify(record)}`;
  });
  return sha256(`{${entries.join(',')}}`);
}

export interface AnnotatedTest {
  qualifiedName: string[];
  ids: string[];
  skipped: boolean;
  todo: boolean;
}

interface Token {
  text: string;
  value?: string;
  children?: Token[];
  ids?: string[];
}

// TypeScript 7's parser needs a native process. Its scanner is in-memory. Group
// delimiters first so comments and strings cannot manufacture test statements.
function tokens(source: string) {
  const scanner = createScanner(false, undefined, source);
  const root: Token[] = [];
  const stack = [{ end: '', tokens: root }];
  const pairs = new Map([['(', ')'], ['[', ']'], ['{', '}']]);
  let annotations = 0;
  const annotationIds = new Set<string>();
  let ids: string[] | undefined;
  let newlines = 0;
  let lineStart = true;
  for (let kind = scanner.scan(); kind !== SyntaxKind.EndOfFile; kind = scanner.scan()) {
    if (kind === SyntaxKind.WhitespaceTrivia) continue;
    if (kind === SyntaxKind.NewLineTrivia) {
      if (++newlines > 1) ids = undefined;
      lineStart = true;
      continue;
    }
    const text = scanner.getTokenText();
    if (scanner.isUnterminated() || scanner.hasUnicodeEscape() || scanner.hasExtendedUnicodeEscape() ||
        kind === SyntaxKind.Unknown || kind === SyntaxKind.TemplateHead || kind === SyntaxKind.ConflictMarkerTrivia ||
        text === '/' || text === '/=') return { root, valid: false, annotations, annotationIds };
    if (kind === SyntaxKind.SingleLineCommentTrivia || kind === SyntaxKind.MultiLineCommentTrivia) {
      const count = text.match(/@req\b/g)?.length ?? 0;
      annotations += count;
      const found = Array.from(text.matchAll(new RegExp(`@req[ \\t]+(${idPattern})(?![\\w-])`, 'g')), match => match[1]!);
      for (const id of found) annotationIds.add(id);
      ids = count && lineStart ? found : undefined;
      newlines = 0;
      lineStart = false;
      continue;
    }
    newlines = 0;
    lineStart = false;
    const parent = stack.at(-1)!;
    if ([')', ']', '}'].includes(text)) {
      if (parent.end !== text) return { root, valid: false, annotations, annotationIds };
      stack.pop();
    } else {
      const token: Token = { text, ids };
      if (kind === SyntaxKind.StringLiteral || kind === SyntaxKind.NoSubstitutionTemplateLiteral) {
        token.value = scanner.getTokenValue();
      }
      parent.tokens.push(token);
      const end = pairs.get(text);
      if (end) {
        if (stack.length > 100) return { root, valid: false, annotations, annotationIds };
        stack.push({ end, tokens: token.children = [] });
      }
    }
    ids = undefined;
  }
  return { root, valid: stack.length === 1, annotations, annotationIds };
}

function mentionsTest(tokens: Token[]): boolean {
  return tokens.some(token => ['test', 'it', 'describe', 'require', 'import'].includes(token.value ?? token.text) ||
    token.children && mentionsTest(token.children));
}

function importEnd(list: Token[], start: number) {
  let i = start;
  if (list[i]?.text !== '{') {
    if (!/^[\w$]+$/.test(list[i]?.text ?? '')) return -1;
    i++;
    if (list[i]?.text === ',') i++;
  }
  if (list[i]?.text === '{') i++;
  const path = list[i + 1]?.value;
  if (!path || list[i]?.text !== 'from') return -1;
  const bindings = list.slice(start, i);
  if (path === 'node:test') {
    if (bindings.some(t => !['test', ',', '{'].includes(t.text) ||
        t.children?.some(c => !['test', 'it', 'describe', ','].includes(c.text)))) return -1;
  } else if (mentionsTest(bindings) || /(?:^|[./-])(?:test|spec)s?(?:[./-]|$)/i.test(path)) return -1;
  return i + 2;
}

function testCall(args: Token[], skipped: boolean, todo: boolean) {
  const name = args[0]?.value;
  if (!name || args.length > 1 && args[1]?.text !== ',') return;
  let i = 2;
  if (args[i]?.text === '{') {
    const options = args[i++]!.children!;
    for (let k = 0; k < options.length; k += 4) {
      const key = options[k]!.text;
      const value = options[k + 2];
      if (!['skip', 'todo'].includes(key) || options[k + 1]?.text !== ':' || !value ||
          value.value === undefined && !['true', 'false'].includes(value.text) ||
          options[k + 3] && options[k + 3]!.text !== ',') return;
      if (key === 'skip') skipped ||= value.text !== 'false';
      else todo ||= value.text !== 'false';
    }
    if (i < args.length && args[i++]?.text !== ',') return;
  }
  if (i >= args.length) return skipped || todo ? { name, skipped, todo, body: [] } : undefined;
  if (args[i]?.text === 'async') i++;
  const regular = args[i]?.text === 'function';
  if (regular) i++;
  const params = args[i++];
  if (!params || mentionsTest([params])) return;
  if (regular) {
    if (params.text !== '(' || args[i]?.text !== '{') return;
  } else if ((params.text !== '(' && !/^[a-zA-Z_$][\w$]*$/.test(params.text)) || args[i++]?.text !== '=>') return;
  const body = args.slice(i);
  if (body.at(-1)?.text === ',') body.pop();
  if (!body.length || body.some(token => token.text === ',') || body[0]!.text === '{' && body.length !== 1) return;
  return { name, skipped, todo, body };
}

function scanTestFile(source: string) {
  const { root, valid, annotations, annotationIds } = tokens(source);
  const tests: AnnotatedTest[] = [];
  const names = new Set<string>();
  let consumed = 0;
  let suiteAnnotations = 0;
  let ambiguous = false;
  function statements(list: Token[], parents: string[], skipped: boolean, todo: boolean): boolean {
    let i = 0;
    while (i < list.length) {
      const statement = list[i++]!;
      const word = statement.text;
      if (word === ';') continue;
      if (word === 'import' && !parents.length) {
        i = importEnd(list, i);
        if (i < 0) return false;
        continue;
      }
      if (word === 'function' && list[i + 1]?.text === '(' && list[i + 2]?.text === '{') {
        if (mentionsTest(list.slice(i, i + 3))) return false;
        i += 3;
        continue;
      }
      if (['const', 'let', 'var'].includes(word) && list[i + 1]?.text === '=') {
        const value = list[i + 2];
        if (!value || mentionsTest([list[i]!]) || value.value === undefined && !/^(?:\d+|true|false|null)$/.test(value.text)) return false;
        i += 3;
        continue;
      }
      if (!['describe', 'test', 'it'].includes(word)) return false;
      let skip = skipped;
      let pending = todo;
      if (list[i]?.text === '.') {
        const modifier = list[i + 1]?.text;
        if (modifier === 'skip') skip = true;
        else if (modifier === 'todo') pending = true;
        else return false;
        i += 2;
      }
      const call = list[i++];
      if (call?.text !== '(') return false;
      const block = testCall(call.children!, skip, pending);
      if (!block) return false;
      const qualifiedName = [...parents, block.name];
      if (word === 'describe') {
        consumed += statement.ids?.length ?? 0;
        suiteAnnotations += statement.ids?.length ?? 0;
        if (block.body[0]?.text !== '{' || !statements(block.body[0].children!, qualifiedName, block.skipped, block.todo)) return false;
      } else {
        if (mentionsTest(block.body)) return false;
        const key = JSON.stringify(qualifiedName);
        if (names.has(key)) ambiguous = true;
        names.add(key);
        const ids = statement.ids ?? [];
        consumed += ids.length;
        tests.push({ qualifiedName, ids, skipped: block.skipped, todo: block.todo });
      }
    }
    return true;
  }
  const supported = valid && statements(root, [], false, false);
  const orphanAnnotations = annotations - consumed;
  const fullyAnnotated = supported && !ambiguous && !orphanAnnotations && tests.length > 0 &&
    tests.every(test => test.ids.length > 0);
  return { tests, supported, ambiguous, orphanAnnotations, fullyAnnotated, annotationIds, suiteAnnotations };
}

export function scanAnnotations(testFiles: ReadonlyMap<string, string>) {
  return new Map([...testFiles.keys()].sort().map(path => [path, scanTestFile(testFiles.get(path)!)]));
}
