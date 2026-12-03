import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join,resolve,sep } from "node:path";

import type { TestContext } from "node:test";
import test from "node:test";
import { saveIssueDispositions } from "../apps/local-module-review/issue-dispositions.ts";
import { inputs,metadata,outputs } from "../apps/mcp-server/contracts.ts";
import { documentPageCommand,missingDocumentPage,numberedDocumentPages } from "../apps/mcp-server/document-pages.ts";
import { DocumentReviewRunner } from "../apps/mcp-server/document-review.ts";
import { observeNativeReview } from "../apps/mcp-server/native-spec-review.ts";
import { createXmiServer } from "../apps/mcp-server/server.ts";
import { documentDelivery,documentReviewSummarySchema,unavailableDocumentReview } from "../packages/core/document-delivery.ts";
import { assessDocumentFindings,collectDocumentReview,documentReviewFocus,documentReviewMaterial,documentReviewStatusSchema } from "../packages/core/document-review.ts";
import { buildReviewBundle } from "../packages/core/spec-review-service.ts";
import { canonical } from "../packages/core/validation.ts";
import { XSpecService } from "../packages/core/xspec-service.ts";

import { SqliteSpecReviewStore } from "../packages/storage/spec-review-store.ts";
import { reviewProject,reviewProjectService } from "./fixtures/spec-review-project.ts";

const session = "00000000-0000-4000-8000-000000000001", child = "00000000-0000-4000-8000-000000000002";
const line = (v: unknown) => JSON.stringify(v) + "\n";
function response(p: ReturnType<typeof reviewProject>) {
  return {schema_version: "XMI-DOCUMENT-REVIEW-RESPONSE/1", project_id: p.project_id, model_version: p.model_version,
    findings: [{id: "DOC-1", severity: "BLOCKING", statement: "Save/reload failure recovery needs definition; otherwise users may lose input.",
      evidence: [{item_id: "REQ-REVIEW", quote: "Save a note and reload it."}], suggestion: "Specify failure feedback and retry."},
    {id: "DOC-2", statement: "Define persistence when storage is full, to make the outcome testable.",
      evidence: [{item_id: "DATA-REVIEW", quote: "Public data persists locally."}], suggestion: "State the failure outcome.", edge_ids: ["extra metadata"]}],
    questions: ["What happens if local storage is unavailable?"]};
}

test("document review retains grounded suggestions without coverage ledgers and separates bad findings/extra references", () => {
  const p = reviewProject(35), bundle = buildReviewBundle(p), raw = response(p);
  const result = collectDocumentReview(bundle, undefined, {...raw,
    findings: [...raw.findings, {...raw.findings[0], evidence: [{file_path: "invented.md", quote: "not supplied"}]}, {statement: "missing evidence"}],
    unresolved_ids: Array.from({length: 17}, (_, i) => `BILL-${i}`), questions: [...raw.questions, null]});
  assert.equal(result.findings.length, 2); assert.equal(result.findings[0]!.severity, "BLOCKING");
  assert.equal(result.follow_up_refs.length, 17); assert.equal(result.questions.length, 1);
  assert.ok(result.notes.some(n => n.includes("引用未能"))); assert.ok(result.notes.some(n => n.includes("17个")));
  assert.ok(result.findings.every(f => f.evidence.every(e => bundle.candidate.files.some(d => d.path === e.file_path && d.content.includes(e.quote)))));
  for (const wrong of [{project_id: "other"}, {model_version: p.model_version + 1}])
    assert.throws(() => collectDocumentReview(bundle, undefined, {...raw, ...wrong}), /DOCUMENT_REVIEW_VERSION_MISMATCH/);
});

test("readable document and module inputs omit full model/json and distinguish unavailable module material", () => {
  const p = reviewProject(); p.items.find(i => i.id === "REQ-REVIEW")!.tags = ["module:Notes"];
  const b = buildReviewBundle(p), all = documentReviewMaterial(b), module = documentReviewMaterial(b, "Notes");
  assert.equal(all.documents.length, 14); assert.ok(all.documents.every(d => d.path.endsWith(".md")));
  assert.equal("model" in all, false); assert.equal("candidate" in all, false);
  assert.ok(module.documents[0]!.content.includes("Save a note and reload it."));
  assert.ok(module.documents[0]!.content.includes("Create a note then see the saved result."));
  assert.ok(module.documents[0]!.content.includes("Valid input persists on reload; invalid input creates nothing."));
  assert.equal(module.documents[0]!.content.includes("Public data persists locally."), false);
  assert.throws(() => documentReviewMaterial(b, "Missing"), /DOCUMENT_REVIEW_MODULE_NOT_FOUND/);
  const result = collectDocumentReview(b, "Notes", response(p));
  assert.equal(result.findings.length, 1); assert.ok(result.notes.some(n => n.includes("补充材料")));
});

test("incremental scope uses confirmed changes, related acceptance, and open blocking subjects", () => {
  const previous = reviewProject(), current = structuredClone(previous);
  current.model_version++;
  const item = current.items.find(i => i.id === "REQ-REVIEW")!;
  item.statement += " Show the saved time on reload.";
  current.items.find(i => i.id === "COST-REVIEW")!.updated_at = "2026-11-22T00:00:00.000Z";
  current.items.push({...item, id: "DRAFT-REVIEW", status: "PROPOSED", statement: "Change the public experience."});
  const focus = documentReviewFocus(current, previous, ["DATA-REVIEW"]);
  assert.equal(focus.mode, "INCREMENT");
  assert.deepEqual(focus.changed_ids, ["REQ-REVIEW"]);
  assert.deepEqual(focus.acceptance_ids, ["AC-REVIEW"]);
  assert.deepEqual(new Set(focus.context_ids), new Set(["FLOW-REVIEW", "REQ-REVIEW", "AC-REVIEW", "DATA-REVIEW"]));
  assert.equal(documentReviewFocus(current, {...previous, project_id: "XMI-OTHER-PROJECT"}).mode, "INITIAL");
});

test("only grounded current acceptance choices enter Owner review; verification and advice remain visible", () => {
  const project = reviewProject();
  project.open_questions.push({id: "ASK-RETRY", question: "Should a failed save be retried automatically?", status: "OPEN",
    priority: "P2", reason: "Open in the approved delivery", affected_ids: ["REQ-REVIEW"]});
  project.open_questions.push({id: "ASK-OTHER", question: "Should public notes show a title?", status: "OPEN",
    priority: "P2", reason: "Another delivery", affected_ids: ["DATA-REVIEW"]});
  const bundle = buildReviewBundle(project);
  const raw = response(project), req = raw.findings[0]!;
  const affected_ids = ["REQ-REVIEW"], basis = {item_id: "REQ-REVIEW", quote: "Save a note and reload it."};
  const finding = {...req, affected_ids, severity: "WARNING"};
  const responseValue = collectDocumentReview(bundle, undefined, {...raw, findings: [
    {...finding, id: "YES", delivery_impact: {kind: "PRODUCT_CHOICE", criterion_id: "AC-REVIEW",
      decision_id: "ASK-RETRY", impact: "Users choose whether a failed save is retried automatically.", basis}},
    {...finding, id: "OUTSIDE-DELIVERY", delivery_impact: {kind: "PRODUCT_CHOICE", criterion_id: "AC-REVIEW",
      impact: "Introduce payments and an expiration ledger.", basis}},
    {...finding, id: "UNRELATED-QUESTION", delivery_impact: {kind: "PRODUCT_CHOICE", criterion_id: "AC-REVIEW",
      decision_id: "ASK-OTHER", impact: "Introduce payments and an expiration ledger.", basis}},
    {...finding, id: "ACTUAL-GAP", severity: "BLOCKING", delivery_impact: {kind: "PRODUCT_CHOICE", criterion_id: "AC-REVIEW",
      decision_id: "DOES-NOT-EXIST", impact: "Verify that the dependency can return its existing failure state.", basis}},
    {...finding, id: "NO-BASIS", delivery_impact: {kind: "PRODUCT_CHOICE", criterion_id: "AC-REVIEW", impact: "Add an unrelated account dashboard."}},
    {...finding, id: "WRONG-BASIS", delivery_impact: {kind: "PRODUCT_CHOICE", criterion_id: "AC-REVIEW", impact: "Redesign the whole storage lifecycle.", basis: {...basis, quote: "Use a new database."}}},
    {...finding, id: "TEST", delivery_impact: {kind: "VERIFY", criterion_id: "AC-REVIEW", impact: "Reload after forcing a failed save."}},
    {...finding, id: "LATER", delivery_impact: {kind: "FOLLOW_UP", impact: "A storage usage chart can wait."}},
    {...finding, id: "NO-LINK", affected_ids: ["DATA-REVIEW"], delivery_impact: {kind: "PRODUCT_CHOICE", criterion_id: "AC-REVIEW", impact: "Unlinked question."}},
    {...finding, id: "REUSE", suggestion: basis.quote, delivery_impact: {kind: "REUSE", impact: "Use the approved reload rule.", basis}},
    {...finding, id: "NEW-WORDING", delivery_impact: {kind: "REUSE", impact: "Proposed replacement is new.", basis}},
    {...req, id: "REAL-BLOCKER", delivery_impact: {kind: "FOLLOW_UP", impact: "A label cannot remove blocking impact."}},
    {...req, id: "BAD-IMPACT", delivery_impact: {kind: "NOT_A_ROUTE"}},
  ]});
  const {routed, delivery_triage} = assessDocumentFindings(project, responseValue.findings, {acceptance_ids: ["AC-REVIEW"]});
  assert.deepEqual(routed.map(f => f.delivery_action),
    ["ASK_OWNER", "FOLLOW_UP", "FOLLOW_UP", "VERIFY", "FOLLOW_UP", "FOLLOW_UP", "VERIFY", "FOLLOW_UP", "FOLLOW_UP", "REUSE", "FOLLOW_UP", "VERIFY", "VERIFY"]);
  assert.deepEqual(delivery_triage, {owner_choices: 1, verification: 4, follow_up: 7, reused: 1});
  assert.match(responseValue.notes[0]!, /交付影响格式不完整/);
  assert.equal(assessDocumentFindings(project, [responseValue.findings[0]!], {acceptance_ids: []}).routed[0]!.delivery_action, "FOLLOW_UP");
  project.open_questions[0]!.status = "RESOLVED";
  assert.equal(assessDocumentFindings(project, [responseValue.findings[0]!]).routed[0]!.delivery_action, "FOLLOW_UP");
});

test("a citation must occur on a read page as well as in the original same-version document", () => {
  const p = reviewProject(), b = buildReviewBundle(p), raw = response(p);
  const file = documentReviewMaterial(b).documents.find(doc => doc.content.includes("Save a note and reload it."))!;
  const quoted = {file_path: file.path, quote: "Save a note and reload it."};
  const value = {...raw, findings: [{...raw.findings[0], evidence: [quoted]}]};
  assert.equal(collectDocumentReview(b, undefined, value, []).findings.length, 0);
  assert.equal(collectDocumentReview(b, undefined, value, [{path: file.path, content: quoted.quote}]).findings.length, 1);
});

function fixture(t: TestContext) {
  const data = reviewProjectService(), root = mkdtempSync(join(tmpdir(), "xmi-document-review-"));
  const sessions = join(root, "sessions"), date = join(sessions, "2026", "10", "17"), native = join(root, "native"), directory = join(root, "review");
  mkdirSync(date, {recursive: true}); mkdirSync(native);
  const parent = join(date, `rollout-${session}.jsonl`), childLog = join(date, `rollout-${child}.jsonl`);
  writeFileSync(parent, line({type: "session_meta", payload: {id: session}}));
  writeFileSync(join(native, session + ".host.json"), line({session_id: session, event: "UserPromptSubmit"}));
  const runner = new DocumentReviewRunner({directory, sessions, native});
  t.after(() => {runner.close(); data.store.close(); rmSync(root, {recursive: true, force: true});});
  const start = () => documentReviewStatusSchema.parse(runner.start(data.project, "one", session, () => data.service.get(data.project.project_id)));
  function deliver(options: {badQuote?: boolean; partial?: boolean; clean?: boolean; advisoryOnly?: boolean;
    firstPage?: "RETRY" | "SKIP" | "SECOND_RETRY" | "OUTSIDE" | "WRONG_FILE_READ" | "UNLINKED";
    repeatPage?: "SAME" | "ALTERED_NATIVE" | "ALTERED_DELIVERY" | "OUTSIDE" | "REUSED_CALL_ID"} = {}) {
    const prepared = start(), job = prepared.host_job!; assert.ok(job);
    const db = new SqliteSpecReviewStore(join(directory, "reviews.sqlite"));
    const saved = db.get(data.project.project_id, prepared.run_id!)!; db.close();
    const host = saved.run.host!, packet = readFileSync(host.material_path, "utf8"), value = response(data.project);
    if (options.clean) {value.findings = []; value.questions = [];}
    if (options.advisoryOnly) value.findings = value.findings.slice(1);
    if (options.badQuote) value.findings[0]!.evidence[0]!.quote = "not supplied";
    const path = "/root/" + job.task_name, text = JSON.stringify(value), pages = numberedDocumentPages(JSON.parse(packet));
    const workdir = host.material_path + ".pages";
    const attempt = (callId: string, page: number, output: string, delivered = output, deliveredId = callId, cwd = workdir) => [
      {type: "response_item", payload: {type: "custom_tool_call", namespace: "functions", name: "exec", call_id: callId}},
      {type: "event_msg", payload: {type: "item_completed", item: {type: "CommandExecution", status: "completed", cwd,
        exit_code: 0, command: ["pwsh", "-Command", documentPageCommand(page)], aggregated_output: output}}},
      {type: "response_item", payload: {type: "custom_tool_call_output", call_id: deliveredId, output: [
        {type: "input_text", text: "Script completed\nWall time 0.5 seconds\nOutput:\n"}, {type: "input_text", text: delivered}]}}
    ];
    const failure = missingDocumentPage(0);
    const firstAttempt = attempt("miss-1", 0, options.firstPage === "WRONG_FILE_READ" ? pages[1]! : failure,
      undefined, options.firstPage === "UNLINKED" ? "other-call" : "miss-1", options.firstPage === "OUTSIDE" ? root : workdir);
    const repeatedPage = options.repeatPage ? attempt(options.repeatPage === "REUSED_CALL_ID" ? "read-0" : "repeat-0",
      2, options.repeatPage === "ALTERED_NATIVE" ? "changed" : pages[1]!,
      options.repeatPage === "ALTERED_DELIVERY" ? "changed" : pages[1]!, undefined,
      options.repeatPage === "OUTSIDE" ? root : workdir) : [];
    writeFileSync(childLog, [
      {type: "session_meta", payload: {id: child, parent_thread_id: session, thread_source: "subagent",
        source: {subagent: {thread_spawn: {parent_thread_id: session, agent_path: path}}}}},
      ...attempt("read-index", 1, pages[0]!, options.partial ? pages[0]!.slice(0, 20) : pages[0]),
      ...(options.firstPage ? firstAttempt : []),
      ...(options.firstPage === "SECOND_RETRY" ? attempt("miss-2", 0, failure) : []),
      ...pages.slice(1).flatMap((page, i) => options.firstPage === "SKIP" && i === 0 ? [] :
        attempt(`read-${i}`, i + 2, page + "\n", page)),
      ...repeatedPage,
      // No context-token ledger is needed to return grounded document advice.
      {type: "response_item", payload: {type: "message", role: "assistant", phase: "final_answer", content: [{type: "output_text", text}]}}
    ].map(line).join(""));
    appendFileSync(parent, [
      {type: "response_item", payload: {type: "function_call", namespace: "collaboration", name: "spawn_agent", call_id: "launch-1",
        arguments: JSON.stringify({task_name: job.task_name, fork_turns: "none", message: "synthetic document review fixture"})}},
      {type: "event_msg", payload: {type: "item_completed", item: {type: "SubAgentActivity", kind: "started", id: "launch-1", agent_thread_id: child, agent_path: path}}},
      {type: "event_msg", payload: {type: "item_completed", item: {type: "SubAgentActivity", kind: "completed", agent_thread_id: child, agent_path: path}}},
      {type: "response_item", payload: {type: "agent_message", author: path, recipient: "/root", content: [{type: "input_text",
        text: `Message Type: FINAL_ANSWER\nTask name: /root\nSender: ${path}\nPayload:\n${text}`}]}},
    ].map(line).join(""));
    return {prepared, host, packet};
  }
  return {...data, runner, directory, native, sessions, start, deliver};
}

test("default document runner collects actual-source fixtures once, preserves advisory priority and canonical state", t => {
  const f = fixture(t), before = canonical(f.project), events = f.service.history(f.project.project_id), {prepared, packet} = f.deliver();
  const input = JSON.parse(JSON.parse(packet).introduction); assert.equal(input.schema_version, "XMI-DOCUMENT-REVIEW-INDEX/1");
  assert.equal("model" in input, false); assert.ok(input.sources.length >= 14); assert.equal("covered_ids" in input.response_schema.properties, false);
  assert.equal(f.runner.status(f.project, prepared.run_id!, session).state, "RUNNING", "status does not commit");
  const done = f.start(); assert.equal(done.state, "COMPLETED"); assert.equal(done.source_verified, true);
  assert.equal(done.total_findings, 2); assert.equal(done.findings[0]!.severity, "BLOCKING"); assert.equal(done.gate_eligible, false);
  assert.deepEqual(f.start(), done);
  const page = documentReviewStatusSchema.parse(f.runner.status(f.project, prepared.run_id!, session, 0, 1));
  assert.equal(page.findings.length, 1); assert.equal(page.next_offset, 1);
  const db = new SqliteSpecReviewStore(join(f.directory, "reviews.sqlite"));
  assert.equal(db.get(f.project.project_id, prepared.run_id!)!.sequence, 3); db.close();
  assert.equal(canonical(f.service.get(f.project.project_id)), before); assert.deepEqual(f.service.history(f.project.project_id), events);
  assert.equal(f.runner.status({...f.project, model_version: f.project.model_version + 1}, prepared.run_id!, session).state, "STALE");
});

test("one ungrounded opinion leaves the other native opinion available with a note", t => {
  const f = fixture(t); f.deliver({badQuote: true}); const done = f.start();
  assert.equal(done.state, "COMPLETED"); assert.equal(done.total_findings, 1); assert.equal(done.findings[0]!.id, "DOC-2");
  assert.ok(done.notes.some(n => n.includes("引用未能")));
});

test("a literal page typo can be corrected once by the same reviewer without product confirmation or M8 evidence", t => {
  const f = fixture(t), before = f.service.history(f.project.project_id), {prepared} = f.deliver({firstPage: "RETRY"});
  assert.match(prepared.host_job!.message, /correct that number once/);
  const done = f.start();
  assert.equal(done.state, "COMPLETED");
  assert.equal(done.source_verified, true);
  assert.equal(done.gate_eligible, false);
  const repeated = f.runner.start(f.project, "other-key", session, () => f.service.get(f.project.project_id));
  assert.equal(repeated.run_id, done.run_id);
  assert.equal(repeated.host_job, null);
  assert.deepEqual(f.service.history(f.project.project_id), before);
});

test("an identical native page reread preserves the advisory result without counting as extra coverage", t => {
  const f = fixture(t);
  const {host, packet} = f.deliver({repeatPage: "SAME"});
  const native = observeNativeReview(f.sessions, host, packet);
  assert.ok(native.state === "COMPLETED");
  assert.equal(native.observedPages?.length, numberedDocumentPages(JSON.parse(packet)).length);
  const done = f.start();
  assert.equal(done.state, "COMPLETED");
  assert.equal(done.source_verified, true);
  assert.equal(done.gate_eligible, false);
});

test("a repeated page still needs authentic bytes and a unique, correctly scoped tool call", async t => {
  for (const mode of ["ALTERED_NATIVE", "ALTERED_DELIVERY", "OUTSIDE", "REUSED_CALL_ID"] as const) {
    await t.test(mode, st => {
      const f = fixture(st); f.deliver({repeatPage: mode});
      const result = f.start();
      assert.ok(["INCOMPLETE", "UNVERIFIED"].includes(result.state));
      assert.equal(result.source_verified, false);
      assert.equal(result.gate_eligible, false);
    });
  }
});

test("a second session reuses a prepared version without claiming the reviewer has launched", t => {
  const f = fixture(t), prepared = f.start();
  writeFileSync(join(f.native, child + ".host.json"), line({session_id: child, event: "UserPromptSubmit"}));
  const repeated = f.runner.start(f.project, "second-session", child, () => f.service.get(f.project.project_id));
  assert.equal(repeated.run_id, prepared.run_id);
  assert.equal(repeated.state, "AWAITING_AGENT");
  assert.equal(repeated.host_job, null);
});

test("a failed read cannot substitute for the page, justify extra retries or permit another path to return content", async t => {
  for (const mode of ["SKIP", "SECOND_RETRY", "OUTSIDE", "WRONG_FILE_READ", "UNLINKED"] as const) {
    await t.test(mode, st => {
      const f = fixture(st); f.deliver({firstPage: mode});
      const result = f.start();
      assert.ok(["INCOMPLETE", "UNVERIFIED"].includes(result.state));
      assert.equal(result.source_verified, false);
      assert.equal(result.gate_eligible, false);
    });
  }
});

test("incomplete native delivery and changed packet cannot be committed as document advice", t => {
  const f = fixture(t), {host} = f.deliver({partial: true});
  assert.equal(f.start().state, "INCOMPLETE");
  appendFileSync(host.material_path, "tampered"); assert.equal(f.start().state, "UNVERIFIED");
});

test("native MCP routes to document rereview, accepts module selector and refuses author approval/result fields", async t => {
  const f = fixture(t), server = createXmiServer(f.service, {hostSpecReview: f.runner});
  const client = new Client({name: "document-review-fixture", version: "1"}), [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a); await client.connect(b); t.after(async () => {await client.close(); await server.close();});
  const args = {schema_version: "0.1.0", project_id: f.project.project_id, expected_version: f.project.model_version, idempotency_key: "mcp", session_id: session};
  const result = await client.callTool({name: "xmi_spec_review_start", arguments: args});
  const envelope = outputs.xmi_spec_review_start.parse(result.structuredContent);
  assert.ok(envelope && typeof envelope === "object" && "ok" in envelope && envelope.ok && "data" in envelope);
  const review = documentReviewStatusSchema.parse(envelope.data);
  assert.equal(review.schema_version, "XMI-DOCUMENT-REVIEW/1"); assert.equal(review.state, "AWAITING_AGENT");
  assert.equal(inputs.xmi_spec_review_start.safeParse({...args, interview_module: "Notes"}).success, true);
  for (const extra of [{approved: true}, {result: "PASS"}, {reviewer_json: response(f.project)}])
    assert.equal(inputs.xmi_spec_review_start.safeParse({...args, ...extra}).success, false);
  assert.equal(metadata.xmi_spec_review_start.write, true); assert.equal(metadata.xmi_spec_review_status.write, false);
  assert.ok(metadata.xmi_spec_review_start.description.includes("do not enumerate"));
});

test("delivery lookup survives runner restart, checks native source and version, and ignores newer module advice", t => {
  const f = fixture(t);
  assert.equal(f.runner.summary(f.project).state, "NOT_STARTED");
  const {prepared, host} = f.deliver();
  assert.equal(f.runner.summary(f.project).state, "RUNNING", "read-only lookup cannot commit a returned result");
  f.start();
  const summary = f.runner.summary(f.project);
  assert.equal(summary.state, "COMPLETED"); assert.equal(summary.source_verified, true);
  assert.equal(summary.run_id, prepared.run_id); assert.equal(summary.finding_count, 2);
  assert.equal(documentDelivery(summary, true).stage, "VERIFY_INCREMENT");
  const db = new SqliteSpecReviewStore(join(f.directory, "reviews.sqlite"));
  const saved = db.get(f.project.project_id, prepared.run_id!)!;
  db.prepare(saved.bundle, "module-only", {...host, interview_module: "Notes"}); db.close();
  assert.equal(f.runner.summary(f.project).run_id, prepared.run_id, "module review cannot replace the full review");
  const stale = f.runner.summary({...f.project, model_version: f.project.model_version + 1});
  assert.equal(stale.state, "STALE"); assert.equal(stale.reviewed_model_version, f.project.model_version);
  const staleDelivery = documentDelivery(stale, true);
  assert.equal(staleDelivery.stage, "REFRESH_REVIEW", "published stage still records stale review");
  assert.deepEqual(staleDelivery.document_review, stale);
  assert.match(staleDelivery.next_action, /自动继续一次当前版本的轻量独立复审/);
  assert.match(staleDelivery.next_action, /不再要求确认旧清单/);
  assert.match(documentDelivery(stale).next_action, /审核当前版本/);
  assert.match(documentDelivery(stale).next_action, /自动重建同版顶层系统架构文档/);
  assert.equal(documentDelivery(stale, false).stage, "CHECK_SPEC");
  const root = join(f.directory, "..");
  const restarted = new DocumentReviewRunner({directory: f.directory, sessions: join(root, "sessions"), native: join(root, "native")});
  try {
    assert.deepEqual(restarted.summary(f.project), summary);
    appendFileSync(host.material_path, "changed");
    assert.equal(restarted.summary(f.project).state, "UNVERIFIED");
  } finally {restarted.close();}
});

test("clean review enables the light delivery step, not formal readiness or product adoption", t => {
  const f = fixture(t), before = canonical(f.service.get(f.project.project_id));
  f.deliver({clean: true}); f.start();
  const summary = f.runner.summary(f.project), workflow = documentDelivery(summary, true);
  assert.equal(workflow.stage, "READY_TO_EXPORT"); assert.equal(workflow.formal_assurance, "NOT_ESTABLISHED");
  const xspec = new XSpecService(), finalized = xspec.finalizeForExport(f.project, {}, summary);
  assert.equal(finalized.validation.package_valid, true);
  assert.equal(finalized.validation.readiness_evaluation.hard_gate_ready, false);
  assert.equal(finalized.artifact.files.length, 16);
  const report = finalized.artifact.files.find(file => file.path === "READINESS-REPORT.md")!.content;
  assert.ok(report.includes("Document review: COMPLETED")); assert.ok(report.includes(summary.run_id!));
  assert.ok(report.includes("Formal permission isolation: NOT VERIFIED"));
  const document = JSON.parse(finalized.artifact.files.find(file => file.path === "xspec.json")!.content);
  assert.equal(document.readiness.status, "NOT_READY");
  assert.equal(document.readiness.hard_gates.find((g: {id: string}) => g.id === "RG-SPEC-REVIEW").passed, false);
  assert.equal(canonical(f.service.get(f.project.project_id)), before);
  assert.equal(documentDelivery(unavailableDocumentReview(f.project), true).stage, "REVIEW_UNAVAILABLE");
  assert.equal(documentDelivery({...summary, note_count: 1}, true).stage, "READY_TO_EXPORT");
  assert.equal(documentDelivery(summary, false).stage, "CHECK_SPEC");
  for (const changed of [{source_verified: false}, {run_id: null}, {current_model_version: summary.current_model_version + 1}, {formal_isolation_verified: true}]) {
    assert.equal(documentReviewSummarySchema.safeParse({...summary, ...changed}).success, false);
  }
});

test("remaining advisory notes need no confirmation and do not prevent requesting exact export", t => {
  const f = fixture(t);
  const before = canonical(f.project);
  f.deliver({advisoryOnly: true});
  const completed = f.start();
  assert.equal(completed.findings[0]!.delivery_action, "FOLLOW_UP");
  assert.equal(completed.questions.length, 1);
  assert.deepEqual(completed.delivery_triage, {owner_choices: 0, verification: 0, follow_up: 1, reused: 0});
  const summary = f.runner.summary(f.project);
  assert.equal(documentDelivery(summary, true).stage, "READY_TO_EXPORT");
  assert.equal(documentDelivery(summary, false).stage, "CHECK_SPEC");
  const exported = new XSpecService().finalizeForExport(f.project, {}, summary);
  assert.equal(exported.validation.package_valid, true);
  assert.equal(exported.validation.readiness_evaluation.hard_gate_ready, false);
  assert.equal(canonical(f.service.get(f.project.project_id)), before);
});

test("handled independent findings and questions retain dispositions without changing the original review or product",t=>{
  const f=fixture(t),before=canonical(f.project);f.deliver();const status=f.start();
  assert.equal(status.findings.length,2);assert.equal(status.questions.length,1);
  const store=new SqliteSpecReviewStore(join(f.directory,"reviews.sqlite"));
  const original=canonical(store.get(f.project.project_id,status.run_id!)!.run.response);
  const reviewId=randomUUID();
  saveIssueDispositions(f.native,f.project.project_id,[...status.findings.map((finding,index)=>({review_id:reviewId,project_id:f.project.project_id,
    source_run_id:status.run_id!,issue_id:finding.id,problem:finding.statement,action:index===0?"IGNORE" as const:"DEFER" as const,subject:[],
    source_ref:"fixture:TEST_ONLY-handling",handled_at_version:f.project.model_version})),
    {review_id:reviewId,project_id:f.project.project_id,source_run_id:status.run_id!,issue_id:"QUESTION-1",problem:status.questions[0]!,action:"DEFER",subject:[],
      source_ref:"fixture:TEST_ONLY-handling",handled_at_version:f.project.model_version}]);
  const after=f.runner.status(f.project,status.run_id!,session);
  assert.ok(after.schema_version==="XMI-DOCUMENT-REVIEW/1");
  assert.equal(after.findings.length,0);assert.equal(after.total_reported_findings,2);assert.equal(after.handled_findings?.length,2);
  assert.equal(after.questions.length,0);assert.equal(after.handled_question_count,1);
  assert.equal(documentDelivery(f.runner.summary(f.project),true).stage,"READY_TO_EXPORT");
  assert.equal(canonical(store.get(f.project.project_id,status.run_id!)!.run.response),original);store.close();
  assert.equal(canonical(f.service.get(f.project.project_id)),before);
});

test("MCP audit, readiness, compilation and validation report the collected review rather than unavailable advice", async t => {
  const f = fixture(t); f.deliver({clean: true}); f.start();
  const server = createXmiServer(f.service, {hostSpecReview: f.runner});
  const client = new Client({name: "delivery-review-fixture", version: "1"});
  const [a, b] = InMemoryTransport.createLinkedPair(); await server.connect(a); await client.connect(b);
  t.after(async () => {await client.close(); await server.close();});
  const before = canonical(f.service.get(f.project.project_id));
  for (const name of ["xmi_audit_run", "xmi_readiness_evaluate", "xmi_xspec_compile", "xmi_xspec_validate"] as const) {
    const result = await client.callTool({name, arguments: {schema_version: "0.1.0", project_id: f.project.project_id,
      expected_version: f.project.model_version}});
    const envelope = JSON.parse(JSON.stringify(outputs[name].parse(result.structuredContent)));
    assert.equal(envelope.ok, true, JSON.stringify(envelope));
    assert.equal(envelope.data.delivery_workflow.document_review.state, "COMPLETED", name);
    assert.equal(envelope.data.delivery_workflow.document_review.source_verified, true);
    assert.equal(envelope.data.delivery_workflow.formal_assurance, "NOT_ESTABLISHED");
  }
  const compact = await client.callTool({name: "xmi_xspec_validate", arguments: {schema_version: "0.1.0",
    project_id: f.project.project_id, expected_version: f.project.model_version, detail: "summary"}});
  const envelope = JSON.parse(JSON.stringify(outputs.xmi_xspec_validate.parse(compact.structuredContent)));
  assert.equal(envelope.ok, true);
  assert.equal(envelope.data.delivery_workflow.review_state, "COMPLETED");
  assert.equal(envelope.data.delivery_workflow.review_source_verified, true);
  assert.equal(envelope.data.delivery_workflow.reviewed_model_version, f.project.model_version);
  assert.equal(envelope.data.delivery_workflow.finding_count, f.runner.summary(f.project).finding_count);
  assert.equal(envelope.data.validation.readiness_evaluation.hard_gate_ready, false);
  assert.equal(canonical(f.service.get(f.project.project_id)), before);
});

for (const changeDuringApproval of [false, true]) test(`export carries the actual review and binds it to exact consent (changed=${changeDuringApproval})`, async t => {
  const f = fixture(t), {host} = f.deliver(); f.start();
  const name = `document-delivery-${f.project.project_id.replace(/^XMI-/, "")}-${changeDuringApproval}`;
  const target = resolve("exports", name), root = resolve("exports"); assert.ok(target.startsWith(root + sep));
  t.after(() => rmSync(target, {recursive: true, force: true}));
  const server = createXmiServer(f.service, {hostSpecReview: f.runner});
  const client = new Client({name: "reviewed-export-fixture", version: "1"}, {capabilities: {elicitation: {form: {}}}});
  let approvals = 0;
  client.setRequestHandler(ElicitRequestSchema, async request => {
    approvals++;
    assert.match(request.params.message, /独立文档复审：已完成/);
    assert.match(request.params.message, /意见 2 项、问题 1 项/);
    assert.doesNotMatch(request.params.message, /独立审查：未执行/);
    assert.match(request.params.message, /正式权限隔离：未验证/);
    if (changeDuringApproval) appendFileSync(host.material_path, "changed after consent preview");
    return {action: "accept", content: {approve: true}};
  });
  const [a, b] = InMemoryTransport.createLinkedPair(); await server.connect(a); await client.connect(b);
  t.after(async () => {await client.close(); await server.close();});
  const before = canonical(f.service.get(f.project.project_id));
  const result = await client.callTool({name: "xmi_export_package", arguments: {schema_version: "0.1.0",
    project_id: f.project.project_id, expected_version: f.project.model_version, idempotency_key: name, package_name: name}});
  const envelope = JSON.parse(JSON.stringify(outputs.xmi_export_package.parse(result.structuredContent)));
  assert.equal(approvals, 1);
  if (changeDuringApproval) {
    assert.equal(envelope.ok, false); assert.equal(envelope.error.code, "DOCUMENT_REVIEW_CHANGED");
    assert.throws(() => readFileSync(join(target, "manifest.json"), "utf8"));
  } else {
    assert.equal(envelope.ok, true, JSON.stringify(envelope)); assert.equal(envelope.data.readiness_status, "NOT_READY");
    assert.equal(envelope.data.delivery_workflow.stage, "EXPORTED");
    assert.equal(envelope.data.delivery_workflow.document_review.finding_count, 2);
    const report = readFileSync(join(target, "READINESS-REPORT.md"), "utf8");
    assert.match(report, /Document review: COMPLETED/); assert.match(report, /Findings\/questions\/verification notes: 2\/1\/0/);
    assert.match(report, /Formal permission isolation: NOT VERIFIED/);
  }
  assert.equal(canonical(f.service.get(f.project.project_id)), before);
});
