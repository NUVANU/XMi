import { createHash } from "node:crypto";
import { z } from "zod";
import type { DomainEvent,Item,Project } from "../shared-types/domain.ts";
import { evaluateRisk } from "./completeness-service.ts";
import { compactFormalMaterial,expandFormalMaterial } from "./formal-review-material.ts";
import type { ReviewBundle } from "./spec-review-service.ts";
import { ARCHITECTURE_LEGACY_MARKER,ARCHITECTURE_PACKAGE_FILE,systemArchitecture } from "./system-architecture.ts";
import { canonical,fingerprint } from "./validation.ts";
import type { XSpecPackagePath } from "./xspec-service.ts";
import { XSPEC_PACKAGE_FILES } from "./xspec-service.ts";

const hash = z.string().regex(/^[a-f0-9]{64}$/u);
export const reviewSubjectSchema = z.strictObject({model_version: z.number().int().positive(), run_id: z.uuid(),
  snapshot_sha256: hash, bundle_sha256: hash});
export type ReviewSubject = z.infer<typeof reviewSubjectSchema>;
export const reviewDeltaSchema = z.strictObject({baseline: reviewSubjectSchema,
  files: z.array(z.enum(XSPEC_PACKAGE_FILES)).min(1).max(XSPEC_PACKAGE_FILES.length), coverage_sha256: hash});
export const reviewCoverageSchema = z.strictObject({kind: z.enum(["REUSED", "INCREMENTAL"]),
  current_bundle_sha256: hash, current_snapshot_sha256: hash, coverage_sha256: hash,
  baseline: reviewSubjectSchema, reviewed_increment: reviewSubjectSchema.optional()});
export type ReviewCoverage = z.infer<typeof reviewCoverageSchema>;

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const same = (a: unknown, b: unknown) => canonical(a ?? null) === canonical(b ?? null);
const docPath = (path: string): path is XSpecPackagePath => XSPEC_PACKAGE_FILES.some(value => value === path);
type Json = Record<string, unknown>;
const object = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);

function contentItem(item: Item) {
  return {...item, version: undefined, updated_at: undefined, source_refs: item.source_refs.filter(source =>
    source.type !== "system_rule" || !source.ref.startsWith("xmi:confirmed-blueprint-binding:")),
  blueprint_detail: {...item.blueprint_detail, feasibility_inputs: undefined, feasibility_fingerprint: undefined}};
}

function projectContext(project: Project) {
  return {...project, items: undefined, model_version: undefined, updated_at: undefined, lifecycle_state: undefined};
}

function substantiveRisk(project: Project) {
  return evaluateRisk(project).findings.map(finding => finding.status === "SATISFIED_BY_PROJECT_MODE"
    ? {reason: finding.reason_code, level: finding.minimum_mode, status: finding.status} : finding);
}

function records(rows: unknown[]): Map<string, unknown> | undefined {
  const result = new Map<string, unknown>();
  for (const row of rows) {
    if (!object(row)) return;
    const key = row.id ?? row.item_id;
    if (typeof key !== "string" || result.has(key)) return;
    result.set(key, row);
  }
  return result;
}

function jsonChanges(before: unknown, after: unknown): [string[], string[]] {
  if (same(before, after)) return [[], []];
  if (object(before) && object(after)) return mergeChanges([...new Set([...Object.keys(before), ...Object.keys(after)])]
    .map(key => jsonChanges(before[key], after[key])));
  if (Array.isArray(before) && Array.isArray(after)) {
    const a = records(before), b = records(after);
    if (a && b && same([...a.keys()].filter(key => b.has(key)), [...b.keys()].filter(key => a.has(key))))
      return mergeChanges([...new Set([...a.keys(), ...b.keys()])].map(key => same(a.get(key), b.get(key))
        ? [[], []] : fragments(a.get(key), b.get(key))));
  }
  return fragments(before, after);
}

function mergeChanges(changes: [string[], string[]][]): [string[], string[]] {
  return [changes.flatMap(row => row[0]), changes.flatMap(row => row[1])];
}

function fragments(before: unknown, after: unknown): [string[], string[]] {
  return [before === undefined ? [] : [canonical(before)], after === undefined ? [] : [canonical(after)]];
}

// Preserve raw source lines for citation. Extra context belongs to the item graph, not to fabricated document text.
function markdownChanges(before: string, after: string): [string[], string[]] {
  if (before === after) return [[], []];
  const lines = (text: string) => text.split("\n").filter(line => line.trim());
  const a = lines(before), b = lines(after);
  const positions = new Map<string, number[]>();
  b.forEach((line, index) => {
    const matches = positions.get(line) ?? [];
    matches.push(index);
    positions.set(line, matches);
  });
  // An ordered set of common lines preserves section moves as changes. Repeated
  // lines are matched by occurrence without building a quadratic diff table.
  const occurrences = new Map<string, number>();
  const pairs = a.flatMap((line, index) => {
    const occurrence = occurrences.get(line) ?? 0;
    occurrences.set(line, occurrence + 1);
    const match = positions.get(line)?.[occurrence];
    return match === undefined ? [] : [{before: index, after: match, previous: -1}];
  });
  const tails: number[] = [];
  pairs.forEach((pair, index) => {
    let lower = 0, upper = tails.length;
    while (lower < upper) {
      const mid = (lower + upper) >>> 1;
      if (pairs[tails[mid]!]!.after < pair.after) lower = mid + 1;
      else upper = mid;
    }
    pair.previous = lower > 0 ? tails[lower - 1]! : -1;
    tails[lower] = index;
  });
  const retainedA = new Set<number>(), retainedB = new Set<number>();
  for (let index = tails.at(-1) ?? -1; index >= 0; index = pairs[index]!.previous) {
    retainedA.add(pairs[index]!.before);
    retainedB.add(pairs[index]!.after);
  }
  const excerpts = (source: string[], retained: Set<number>) => {
    let heading = -1;
    const selected = new Set<number>();
    source.forEach((line, index) => {
      if (/^#{2,6} /u.test(line)) heading = index;
      if (!retained.has(index)) {
        if (heading >= 0) selected.add(heading);
        selected.add(index);
      }
    });
    return source.filter((_, index) => selected.has(index));
  };
  return [excerpts(a, retainedA), excerpts(b, retainedB)];
}

type Material = ReturnType<typeof expandFormalMaterial>;
type Source = Material["candidate_files"][number];
const contextTypes = new Set<Item["type"]>(["permission_rule", "integration", "risk", "exclusion", "data_entity", "solution_blueprint"]);
const highImpactTypes = new Set<Item["type"]>([...contextTypes, "decision", "actor", "vision", "goal", "flow"]);

function comparableJson(path: string, content: string, rebound: Map<string, Item>) {
  const value = JSON.parse(content);
  delete value.spec_version;
  delete value.generated_at;
  if (path === "xspec.json") delete value.provenance_summary.source_ref_count;
  if (path === "manifest.json") {
    delete value.product_model_version;
    delete value.producer_evidence.subject.product_model_version;
    delete value.producer_evidence.subject.spec_version;
    for (const row of value.producer_evidence.item_confirmations) {
      if (rebound.has(row.item_id)) row.item_version = rebound.get(row.item_id)!.version;
    }
  }
  return value;
}

function comparisonFile(file: Source, model: Project, rebound: Map<string, Item>) {
  if (file.path === ARCHITECTURE_PACKAGE_FILE) {
    const appendix = file.content.split(ARCHITECTURE_LEGACY_MARKER).slice(1).join(ARCHITECTURE_LEGACY_MARKER);
    return systemArchitecture({...model, items: model.items.map(item => rebound.get(item.id) ?? item)}, false, true).content +
      ARCHITECTURE_LEGACY_MARKER + appendix;
  }
  if (file.path === "CHANGELOG.md") {
    // The header is compiler metadata. Historical requirement rows below it still matter.
    return file.content.split("\n").slice(6).join("\n");
  }
  if (file.path === "READINESS-REPORT.md") return file.content.split("\n")
    .filter(line => !/^- (?:PASS|NOT PASS) \*\*RG-SOLUTION\*\* — /u.test(line)).join("\n");
  return file.content;
}

export function planFormalCoverage(before: ReviewBundle, after: ReviewBundle, baseline: ReviewSubject, events: DomainEvent[]) {
  if (before.project_id !== after.project_id || before.product_model_version >= after.product_model_version ||
    before.local_input_paths || after.local_input_paths || before.material_kind || after.material_kind) return;
  const previous = before.model as Project, next = after.model as Project;
  if (!same(projectContext(previous), projectContext(next)) || !same(substantiveRisk(previous), substantiveRisk(next)) ||
    !same(before.scope_requirements, after.scope_requirements)) return;
  const older = new Map(previous.items.map(item => [item.id, item]));
  const active = new Map(next.items.map(item => [item.id, item]));
  const rebound = new Map<string, Item>();
  const refreshed = new Set(events.flatMap(({actor, command}) =>
    actor === "agent" && command.kind === "SOLUTION_BLUEPRINT_BINDING_REFRESHED" ? [command.item_id] : []));
  for (const id of refreshed) {
    const a = older.get(id), b = active.get(id);
    if (!a || !b || !a.blueprint_detail || !b.blueprint_detail || !same(contentItem({...a, links: []}), contentItem({...b, links: []})) ||
      !(a.links ?? []).every(link => b.links?.includes(link)) || !(b.links ?? []).every(link => active.has(link))) return;
    rebound.set(id, a);
  }
  const changed = [...new Set([...older.keys(), ...active.keys()])].filter(id => !same(older.get(id), rebound.get(id) ?? active.get(id)));
  if (changed.some(id => [older.get(id), active.get(id)].some(item => item && highImpactTypes.has(item.type)))) return;
  const affected = new Set(changed);
  const connect = (ids: Set<string>, acceptanceOnly = false) => {
    for (const item of [...older.values(), ...active.values()]) {
      if (rebound.has(item.id) || acceptanceOnly && item.type !== "acceptance_criterion") continue;
      const links = item.links ?? [];
      if (ids.has(item.id)) links.forEach(link => affected.add(link));
      if (links.some(link => ids.has(link))) affected.add(item.id);
      if (item.supersedes && (ids.has(item.id) || ids.has(item.supersedes))) {
        affected.add(item.id);
        affected.add(item.supersedes);
      }
    }
  };
  connect(new Set(changed));
  connect(new Set(affected), true);
  const material = expandFormalMaterial(JSON.parse(after.material)), baseMaterial = expandFormalMaterial(JSON.parse(before.material));
  const files = new Map(baseMaterial.candidate_files.map(file => [file.path, file]));
  const sections = material.candidate_files.flatMap(file => {
    const old = files.get(file.path);
    if (!old || !docPath(file.path)) return [];
    const isJson = file.path.endsWith(".json");
    const [removed, added] = isJson
      ? jsonChanges(comparableJson(file.path, old.content, rebound), comparableJson(file.path, file.content, rebound))
      : markdownChanges(comparisonFile(old, previous, rebound), comparisonFile(file, next, rebound));
    if (!removed.length && !added.length) return [];
    // Excerpts must occur verbatim in the corresponding frozen document. A renderer
    // change can defeat that mapping, in which case the complete changed file is used.
    return [{file, old, removed: removed.every(text => old.content.includes(text)) ? removed : [old.content],
      added: added.every(text => file.content.includes(text)) ? added : [file.content]}];
  });
  const coverage_sha256 = fingerprint({baseline, current: {snapshot: after.model_sha256, candidate: after.candidate_sha256, material: after.material_sha256},
    unchanged_items: after.required_ids.filter(id => !affected.has(id)), changed, affected: [...affected].sort(),
    sections: sections.map(({file, removed, added}) => [file.path, fingerprint({removed, added})])});
  if (!changed.length && !sections.length) return {coverage_sha256, delta: null};
  if (!sections.length || !changed.length) return;
  const required_ids = after.required_ids.filter(id => affected.has(id));
  const byId = new Map(material.model.items.map(item => [item.id, item]));
  const contextIds = new Set(next.items.filter(item => contextTypes.has(item.type) && item.status === "CONFIRMED").map(item => item.id));
  const items = material.model.items.filter(item => affected.has(item.id) || contextIds.has(item.id));
  const scope_requirements = after.scope_requirements.filter(scope => scope.scope_ids.some(id => affected.has(id)));
  const required_files = sections.map(({file}) => file.path as XSpecPackagePath);
  const candidate_files = sections.map(({file, added}) => {
    const content = added.join("\n");
    return {path: file.path, original_sha256: file.original_sha256, material_sha256: sha(content), content};
  });
  const packet = {model: {...material.model, items}, candidate_files, required_files, required_ids, scope_requirements,
    candidate_sha256: after.candidate_sha256, material_is_original_package: false,
    incremental: {baseline, changed_item_ids: changed, linked_item_ids: required_ids,
      previous_items: baseMaterial.model.items.filter(item => changed.includes(item.id) || affected.has(item.id) && !byId.has(item.id)),
      previous_file_excerpts: sections.map(({file, removed}) => ({path: file.path, excerpts: removed})),
      context: "Only changed specification excerpts and affected items are in scope. Other current items are reference context."}};
  const raw = canonical(packet);
  const compact = Buffer.byteLength(raw) > 128 * 1024 ? compactFormalMaterial(packet) : raw;
  const text = Buffer.byteLength(compact) < Buffer.byteLength(raw) ? compact : raw;
  const material_bytes = Buffer.byteLength(text);
  if (material_bytes >= after.material_bytes || !required_ids.length) return;
  const subject: Partial<ReviewBundle> = {...after};
  delete subject.bundle_sha256;
  const deltaBody = {...subject, material: text, material_bytes, material_sha256: sha(text), required_ids, scope_requirements,
    incremental: {baseline, files: required_files, coverage_sha256}};
  const delta: ReviewBundle = {...after, ...deltaBody, bundle_sha256: fingerprint(deltaBody)};
  return {coverage_sha256, delta};
}
