import { z } from "zod";
import type { Project } from "../shared-types/domain.ts";
import { requireCondition } from "./errors.ts";
import type { ReviewBundle } from "./spec-review-service.ts";
import { ARCHITECTURE_LEGACY_MARKER,ARCHITECTURE_PACKAGE_FILE } from "./system-architecture.ts";
import { canonical,fingerprint } from "./validation.ts";

const text = (max: number) => z.string().min(1).max(max).refine(s => /\S/u.test(s));
const evidence = z.strictObject({file_path: text(200), quote: text(1000)});
const itemQuote = z.strictObject({item_id: text(100), quote: text(1000)});
const deliveryImpact = z.strictObject({
  kind: z.enum(["PRODUCT_CHOICE", "VERIFY", "FOLLOW_UP", "REUSE"]),
  criterion_id: text(100).optional(),
  decision_id: text(100).optional(),
  impact: text(1000),
  basis: itemQuote.optional(),
});
const deliveryAction = z.enum(["ASK_OWNER", "VERIFY", "FOLLOW_UP", "REUSE"]);
export const deliveryTriageSchema = z.strictObject({
  owner_choices: z.number().int().nonnegative(),
  verification: z.number().int().nonnegative(),
  follow_up: z.number().int().nonnegative(),
  reused: z.number().int().nonnegative(),
});
export const documentFindingSchema = z.strictObject({id: text(100), severity: z.enum(["BLOCKING", "WARNING", "INFO"]),
  statement: text(2000), evidence: z.array(evidence).min(1).max(10), suggestion: text(2000), affected_ids: z.array(text(100)).max(100),
  delivery_impact: deliveryImpact.optional()});
export const documentReviewResponseSchema = z.strictObject({schema_version: z.literal("XMI-DOCUMENT-REVIEW-RESPONSE/1"),
  project_id: text(100), model_version: z.number().int().positive(), findings: z.array(documentFindingSchema).max(100),
  questions: z.array(text(1000)).max(20), follow_up_refs: z.array(text(100)).max(100), notes: z.array(text(300)).max(120)});
const rawFinding = documentFindingSchema.omit({id: true, evidence: true, affected_ids: true, delivery_impact: true}).extend({id: text(100).optional(),
  severity: documentFindingSchema.shape.severity.optional(), affected_ids: z.array(text(100)).max(100).optional(),
  evidence: z.array(z.union([evidence, itemQuote])).min(1).max(10)}).passthrough();
const promptFinding = rawFinding.extend({delivery_impact: deliveryImpact.optional()});
export const documentReviewInputSchema = z.object({schema_version: z.literal("XMI-DOCUMENT-REVIEW-RESPONSE/1"),
  project_id: text(100), model_version: z.number().int().positive(), findings: z.array(z.unknown()).max(100),
  questions: z.array(z.unknown()).max(20).optional()}).passthrough();
export const documentReviewPromptSchema = documentReviewInputSchema.extend({findings: z.array(promptFinding).max(100), questions: z.array(text(1000)).max(20).optional()});
export const documentReviewStatusSchema = z.strictObject({schema_version: z.literal("XMI-DOCUMENT-REVIEW/1"),
  project_id: text(100), model_version: z.number().int().positive(), run_id: z.string().uuid().nullable(),
  state: z.enum(["UNAVAILABLE", "AWAITING_AGENT", "RUNNING", "COMPLETED", "INCOMPLETE", "STALE", "UNVERIFIED"]),
  source_verified: z.boolean(), gate_eligible: z.literal(false), scope: text(1000),
  findings: z.array(documentFindingSchema.extend({delivery_action: deliveryAction.optional()})).max(20),
  total_findings: z.number().int().nonnegative(), next_offset: z.number().int().nonnegative().nullable(),
  delivery_triage: deliveryTriageSchema.optional(),
  questions: documentReviewResponseSchema.shape.questions, follow_up_refs: documentReviewResponseSchema.shape.follow_up_refs,
  notes: documentReviewResponseSchema.shape.notes,
  handled_findings:z.array(z.strictObject({id:text(100),action:z.enum(["IGNORE","DEFER"])})).max(100).optional(),
  total_reported_findings:z.number().int().nonnegative().optional(),handled_question_count:z.number().int().nonnegative().optional(),
  host_job: z.strictObject({task_name: text(100), fork_turns: z.literal("none"), message: text(12000),
    material_bytes: z.number().int().nonnegative(), packet_sha256: z.string().regex(/^[a-f0-9]{64}$/u)}).nullable(), reason: text(1000)});
export type DocumentReviewStatus = z.infer<typeof documentReviewStatusSchema>;

type Finding = z.infer<typeof documentFindingSchema>;
type Item = Project["items"][number];

const confirmed = (p: Project) => p.items.filter(item => item.status === "CONFIRMED");
const itemBehavior = (item: Item) => fingerprint({type: item.type, statement: item.statement, links: item.links,
  priority: item.priority, decision_detail: item.decision_detail});

/** Scope comes from confirmed behavior and criteria, never from a reviewer's choice of new scope. */
export function documentReviewFocus(project: Project, previous?: Project, priorBlockingIds: string[] = []) {
  // A blueprint's derived links span the whole specification. Compare actual approved statements
  // and use the blueprint as context, so a binding refresh does not widen the scope.
  const current = confirmed(project).filter(item => item.type !== "solution_blueprint");
  const criteria = current.filter(item => item.type === "acceptance_criterion");
  if (!previous || previous.project_id !== project.project_id || previous.model_version >= project.model_version)
    return {mode: "INITIAL" as const, acceptance_ids: criteria.map(item => item.id)};
  const before = new Map(confirmed(previous).filter(item => item.type !== "solution_blueprint").map(item => [item.id, item]));
  const after = new Map(current.map(item => [item.id, item]));
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter(id => {
    const old = before.get(id), now = after.get(id);
    return !old || !now || itemBehavior(old) !== itemBehavior(now);
  });
  const focus = new Set([...changed, ...priorBlockingIds.filter(id => after.has(id))]);
  const linked = new Set([...focus].flatMap(id => [...(after.get(id)?.links ?? []), ...(before.get(id)?.links ?? [])]));
  const related = current.filter(item => focus.has(item.id) || linked.has(item.id) || item.links?.some(id => focus.has(id)));
  const subjects = new Set(related.map(item => item.id));
  return {mode: "INCREMENT" as const, baseline_model_version: previous.model_version, changed_ids: changed,
    context_ids: [...subjects], acceptance_ids: criteria.filter(item => subjects.has(item.id) ||
      item.links?.some(id => subjects.has(id)) || related.some(subject => subject.links?.includes(item.id))).map(item => item.id)};
}

/** Project approved content is reused only when the proposed wording is an exact existing rule. */
export function assessDocumentFindings(project: Project, findings: Finding[], focus?: {acceptance_ids: string[]}) {
  const items = new Map(confirmed(project).map(item => [item.id, item]));
  const unresolved = (status: string) => status === "OPEN" || status === "BLOCKING";
  // Reviewers can refer to an existing open choice but cannot create one by
  // linking a proposed feature to an otherwise valid acceptance criterion.
  const pending = new Map<string, string[]>();
  for (const question of project.open_questions.filter(question => unresolved(question.status)))
    pending.set(question.id, question.affected_ids ?? []);
  for (const item of project.items.filter(item => item.type === "decision" && unresolved(item.status) &&
    item.decision_detail?.owner_selection === null)) {
    pending.set(item.id, [...(item.links ?? []), ...item.decision_detail!.linked_requirements, ...item.decision_detail!.linked_flows]);
  }
  const acceptance = focus && new Set(focus.acceptance_ids);
  const delivery_triage = {owner_choices: 0, verification: 0, follow_up: 0, reused: 0};
  const routed = findings.map(finding => {
    const impact = finding.delivery_impact;
    const criterion = impact?.criterion_id ? items.get(impact.criterion_id) : undefined;
    const tiedToAcceptance = criterion?.type === "acceptance_criterion" && (!acceptance || acceptance.has(criterion.id)) &&
      finding.affected_ids.some(id => id === criterion.id || criterion.links?.includes(id) || items.get(id)?.links?.includes(criterion.id));
    const basis = impact?.basis;
    const approved = basis && items.get(basis.item_id);
    const decisionLinks = impact?.decision_id ? pending.get(impact.decision_id) : undefined;
    const groundedChoice = tiedToAcceptance && criterion && basis && approved && finding.affected_ids.includes(approved.id) &&
      (criterion.id === approved.id || criterion.links?.includes(approved.id) || approved.links?.includes(criterion.id)) &&
      decisionLinks?.some(id => id === criterion.id || id === approved.id) &&
      approved.statement.includes(basis.quote) && finding.evidence.some(citation => citation.quote.includes(basis.quote));
    const reuse = impact?.kind === "REUSE" && basis && finding.affected_ids.includes(basis.item_id) &&
      approved?.statement.split(/\r?\n/u).some(line => line.trim() === basis.quote.trim()) &&
      finding.suggestion.trim() === basis.quote.trim();
    let delivery_action: z.infer<typeof deliveryAction>;
    if (impact?.kind === "PRODUCT_CHOICE" && groundedChoice) {
      delivery_action = "ASK_OWNER";
      delivery_triage.owner_choices++;
    } else if (finding.severity === "BLOCKING" || impact?.kind === "VERIFY" && tiedToAcceptance) {
      // Untyped or unlinked blockers remain visible for XMi to check. An advisory label cannot waive them.
      delivery_action = "VERIFY";
      delivery_triage.verification++;
    } else if (reuse) {
      delivery_action = "REUSE";
      delivery_triage.reused++;
    } else {
      delivery_action = "FOLLOW_UP";
      delivery_triage.follow_up++;
    }
    return {...finding, delivery_action};
  });
  return {routed, delivery_triage};
}

export function documentReviewMaterial(bundle: ReviewBundle, interviewModule?: string) {
  const p = bundle.model as Project;
  const files = bundle.candidate.files.filter(f => f.path.endsWith(".md"));
  let documents: {path: string; content: string}[];
  if (interviewModule) {
    const tag = interviewModule.startsWith("module:") ? interviewModule : "module:" + interviewModule;
    const core = p.items.filter(i => i.tags?.includes(tag) && !["REJECTED", "SUPERSEDED"].includes(i.status));
    requireCondition(core.length > 0, "DOCUMENT_REVIEW_MODULE_NOT_FOUND");
    const linked = new Set(core.flatMap(i => i.links ?? [])), selected = new Set(core.map(i => i.id));
    const related = p.items.filter(i => !selected.has(i.id) && !["REJECTED", "SUPERSEDED"].includes(i.status) &&
      (linked.has(i.id) || i.links?.some(id => selected.has(id))));
    const render = (items: typeof core) => items.map(i => `## ${i.id} (${i.status}, v${i.version})\n\n${i.statement}`).join("\n\n");
    documents = [{path: "MODULE-REVIEW.md", content: `# ${interviewModule}\n\n${render(core)}\n\n# 直接关联设定\n\n${render(related)}`}];
    // Module-only review keeps its old bounded common technical context. Full
    // finalization review below receives the complete current architecture.
    documents.push(...files.filter(f => ["PRODUCT-VISION.md", ARCHITECTURE_PACKAGE_FILE, "READINESS-REPORT.md"].includes(f.path))
      .map(f => ({path:f.path,content:f.path === ARCHITECTURE_PACKAGE_FILE && f.content.includes(ARCHITECTURE_LEGACY_MARKER)
        ? f.content.split(ARCHITECTURE_LEGACY_MARKER)[1]! : f.content})));
  } else documents = files.map(({path, content}) => ({path, content}));
  return {project_id: p.project_id, model_version: p.model_version,
    scope: interviewModule ? `模块 ${interviewModule} 的当前陈述、直接链接条目及所附公共文档；未核对其他设定或详情字段。` : "所附可读规格文档及同版项目顶层系统架构设计全文；核对需求、职责、接口、数据、状态与异常路径的一致性，不声称正式独立审计通过。",
    documents, delivery_mode: p.delivery_policy?.effective_mode ?? null,
    scoped_dispositions: (p.delivery_policy?.risk_overrides ?? []).filter(r => r.status === "CONFIRMED")
      .map(({id, scope_ids, minimum_mode, resolution, rationale}) => ({id, scope_ids, minimum_mode, resolution, rationale}))};
}

export function collectDocumentReview(bundle: ReviewBundle, interviewModule: string | undefined, value: unknown,
  observed?: {path: string; content: string}[]) {
  requireCondition(Buffer.byteLength(canonical(value)) <= 256 * 1024, "DOCUMENT_REVIEW_OUTPUT_TOO_LARGE");
  const parsed = documentReviewInputSchema.safeParse(value);
  requireCondition(parsed.success, "DOCUMENT_REVIEW_RESPONSE_INVALID");
  const r = parsed.data, material = documentReviewMaterial(bundle, interviewModule);
  requireCondition(r.project_id === bundle.project_id && r.model_version === bundle.product_model_version, "DOCUMENT_REVIEW_VERSION_MISMATCH");
  const known = new Map((bundle.model as Project).items.map(i => [i.id, i])), notes: string[] = [], findings = [], seen = new Set<string>();
  for (const [index, value] of r.findings.entries()) {
    const result = rawFinding.safeParse(value);
    if (!result.success) {notes.push(`第${index + 1}条意见内容或引用格式不完整，未列入可核对意见。`); continue;}
    const f = result.data;
    const wasRead = (path: string, quote: string) => !observed || observed.some(d => d.path === path && d.content.includes(quote));
    const citations = f.evidence.map(e => {
      if ("file_path" in e) return wasRead(e.file_path, e.quote) && material.documents.some(d => d.path === e.file_path && d.content.includes(e.quote)) ? e : null;
      const item = known.get(e.item_id), doc = material.documents.find(d => d.content.includes(e.quote) && wasRead(d.path, e.quote));
      return item?.statement.includes(e.quote) && doc ? {file_path: doc.path, quote: e.quote} : null;
    });
    if (citations.some(e => e === null)) {notes.push(`第${index + 1}条意见的引用未能在所给材料核对，需补充材料；其余意见保留。`); continue;}
    let id = f.id ?? `DOC-FINDING-${index + 1}`;
    if (seen.has(id)) {id = `DOC-FINDING-${index + 1}`; while (seen.has(id)) id += "-"; notes.push(`第${index + 1}条意见编号重复，已分配显示编号。`);}
    seen.add(id);
    const affected = (f.affected_ids ?? []).filter(id => known.has(id));
    if (affected.length !== (f.affected_ids ?? []).length) notes.push(`第${index + 1}条意见包含无法匹配的条目引用，已单独忽略。`);
    const impact = deliveryImpact.safeParse(f.delivery_impact);
    if (f.delivery_impact !== undefined && !impact.success) notes.push(`第${index + 1}条意见的交付影响格式不完整，保留原意见供核对。`);
    findings.push({id, severity: f.severity ?? "WARNING" as const, statement: f.statement,
      evidence: citations as z.infer<typeof evidence>[], suggestion: f.suggestion, affected_ids: affected,
      ...(impact.success ? {delivery_impact: impact.data} : {})});
  }
  const follow = Array.isArray(r.unresolved_ids) ? [...new Set(r.unresolved_ids.filter((id): id is string => typeof id === "string" && known.has(id)))].slice(0, 100) : [];
  if (Array.isArray(r.unresolved_ids) && r.unresolved_ids.length) notes.push(`另有${r.unresolved_ids.length}个补充核查引用，未当作本轮已读或已确认内容，不影响可核对意见。`);
  const questions = (r.questions ?? []).flatMap(q => {const parsed = text(1000).safeParse(q); if (parsed.success) return [parsed.data];
    notes.push("一条补充问题格式不完整，已单独忽略。"); return [];});
  return documentReviewResponseSchema.parse({schema_version: "XMI-DOCUMENT-REVIEW-RESPONSE/1", project_id: r.project_id,
    model_version: r.model_version, findings, questions, follow_up_refs: follow,
    notes: notes.length > 120 ? [...notes.slice(0, 119), `另有${notes.length - 119}条格式或引用提示。`] : notes});
}

export function validateDocumentReview(bundle: ReviewBundle, interviewModule: string | undefined, value: unknown) {
  const r = documentReviewResponseSchema.parse(value), material = documentReviewMaterial(bundle, interviewModule);
  requireCondition(r.project_id === bundle.project_id && r.model_version === bundle.product_model_version &&
    r.findings.every(f => f.evidence.every(e => material.documents.some(d => d.path === e.file_path && d.content.includes(e.quote)))),
    "DOCUMENT_REVIEW_RESULT_INVALID");
  return r;
}
