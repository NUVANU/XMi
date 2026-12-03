import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import assert from "node:assert/strict";
import fs,{ mkdirSync,mkdtempSync,rmSync,writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import test from "node:test";
import { createModuleReviewHost } from "../apps/local-module-review/adapter.ts";
import { processUserPrompt } from "../apps/local-module-review/hook.ts";
import { createSingleReviewRouter,readSingle } from "../apps/local-module-review/single.ts";
import { inputs,outputs } from "../apps/mcp-server/contracts.ts";
import { DocumentReviewRunner } from "../apps/mcp-server/document-review.ts";
import { createXmiServer,toolDescriptors } from "../apps/mcp-server/server.ts";
import { evaluateRisk } from "../packages/core/completeness-service.ts";
import { DomainError } from "../packages/core/errors.ts";
import { InterviewService } from "../packages/core/interview-service.ts";
import { ProjectService,replay } from "../packages/core/project-service.ts";
import { SolutionService } from "../packages/core/solution-service.ts";
import { itemFingerprint,modeFingerprint } from "../packages/core/validation.ts";
import type { DomainEvent } from "../packages/shared-types/domain.ts";
import { SqliteProjectStore } from "../packages/storage/sqlite.ts";
import { reviewProjectService } from "./fixtures/spec-review-project.ts";

const session = "00000000-0000-4000-8000-000000000001", turn = "00000000-0000-4000-8000-000000000002";
const source = {type: "conversation_turn" as const, ref: "fixture:closing-review"};
function fixture(t: TestContext, withBlueprint = true, history?: DomainEvent[]) {
  const directory = mkdtempSync(join(tmpdir(), "xmi-closing-review-")), db = join(directory, "product.sqlite"), log = join(directory, "session.jsonl");
  const store = new SqliteProjectStore(db), service = new ProjectService(store), seed = reviewProjectService();
  const seededEvents = history ?? seed.service.history(seed.project.project_id);
  const events = withBlueprint ? seededEvents : seededEvents.filter(event => event.command.kind !== "SOLUTION_BLUEPRINT_APPROVED" &&
    !(event.command.kind === "CANDIDATE_EXTRACTED" && event.command.candidate.type === "solution_blueprint"));
  const p = withBlueprint && !history ? seed.project : replay(events);
  store.transaction(tx => {for (const event of events) tx.append(event); tx.save(p);}); seed.store.close();
  const router = createSingleReviewRouter(directory, db, undefined, service);
  const prompt = (text: string) => processUserPrompt({hook_event_name: "UserPromptSubmit", session_id: session, turn_id: turn,
    prompt: text, transcript_path: log}, directory, directory);
  const display = (text: string) => writeFileSync(log, JSON.stringify({type: "session_meta", payload: {id: session}}) + "\n" +
    JSON.stringify({type: "response_item", payload: {type: "message", role: "assistant", phase: "final_answer", content: [{type: "output_text", text}]}}) + "\n");
  const run = (command: unknown) => {const current = service.get(p.project_id); return service.execute({project_id: current.project_id,
    expected_version: current.model_version, idempotency_key: "seed-" + current.model_version, command});};
  const add = (id: string, statement = "A pending scope rule.") => run({kind: "CANDIDATE_EXTRACTED", candidate:
    {id, type: "constraint", statement, status: "PROPOSED", source_refs: [source], tags: ["module:Closing"]}});
  const args = (id: string) => {const current = service.get(p.project_id), item = current.items.find(i => i.id === id)!;
    return {schema_version: "0.1.0" as const, project_id: current.project_id, expected_version: current.model_version, idempotency_key: "action-" + id,
      operation: "xmi_item_confirm" as const, item_id: id, item_version: item.version, fingerprint: itemFingerprint(item), intent: "CONFIRM" as const};};
  const prepare = (requests: unknown[]) => router.prepare(service.get(p.project_id), requests, session);
  const commit = () => {const r = readSingle(directory, session)!; return router.commit(r.project_id, r.project_version, r.review_id, session);};
  prompt("继续");
  const disposers: (() => void)[] = [];
  t.after(() => {for (const dispose of disposers) dispose(); store.close(); rmSync(directory, {recursive: true, force: true});});
  return {directory, db, service, p, router, prompt, display, run, add, args, prepare, commit, disposers};
}
test("an observed finalization schedules the written snapshot; preparation, missing consent and stale replay do not", t => {
  const f = fixture(t);
  const notified: {version: number; database: string}[] = [];
  const router = createSingleReviewRouter(f.directory, f.db, undefined, f.service, (project, database) => {
    assert.deepEqual(f.service.get(project.project_id), project);
    notified.push({version: project.model_version, database});
  });
  const current = f.add("REQ-FORMAL-TRIGGER");
  const prepared = router.prepare(current, [f.args("REQ-FORMAL-TRIGGER")], session, true);
  const commit = () => router.commit(current.project_id, current.model_version, prepared.review_id, session);
  assert.throws(commit, {code: "NATIVE_OWNER_REPLY_REQUIRED"});
  assert.deepEqual(notified, []);
  f.display(prepared.review_text); f.prompt("确认");
  const written = commit();
  assert.deepEqual(notified, [{version: written.model_version, database: f.db}]);
  f.add("REQ-LATER");
  assert.equal(commit().model_version, written.model_version);
  assert.equal(notified.length, 1);
});

test("finalization batch uses the unified confirmation reply without accepting qualified blanket assent",t=>{
  const f=fixture(t);f.add("REQ-UNIFIED");const prepared=f.prepare([f.args("REQ-UNIFIED")]);
  assert.equal(prepared.reply,"确认");assert.match(prepared.review_text,/全部同意请回复“确认”/);
  f.display(prepared.review_text);f.prompt("确认");f.commit();
  assert.equal(f.service.get(f.p.project_id).items.find(i=>i.id==="REQ-UNIFIED")?.status,"CONFIRMED");
  f.add("REQ-QUALIFIED");f.display(f.prepare([f.args("REQ-QUALIFIED")]).review_text);f.prompt("确认，但还要修改");
  assert.throws(f.commit,/NATIVE_OWNER_REPLY_REQUIRED/);
});

test("ordinary settings and a selected structured option share one complete review and one genuine confirmation", t => {
  const f = fixture(t); f.add("REQ-CLOSE-A"); f.add("REQ-CLOSE-B", "另一条完整规则，不能截断。");
  const decision = new InterviewService().analyzeAnswer(f.service.get(f.p.project_id), "用户进入游戏。玩家控制主角。", source).review_decisions
    .find(i => i.id === "DEC-RELATION-USER-PLAYER")!;
  f.run({kind: "CANDIDATE_EXTRACTED", candidate: decision});
  const before = f.service.get(f.p.project_id), events = f.service.history(f.p.project_id).length;
  const prepared = f.prepare([f.args("REQ-CLOSE-A"), {...f.args(decision.id), selected_option_id: "SAME_ENTITY"}, f.args("REQ-CLOSE-B")]);
  assert.equal(prepared.action, "BATCH"); assert.match(prepared.review_text, /本次 3 项/); assert.ok(prepared.review_text.includes("另一条完整规则"));
  for (const option of decision.decision_detail!.options) assert.ok(prepared.review_text.includes(option.label));
  assert.equal(f.service.history(f.p.project_id).length, events); assert.throws(f.commit, /NATIVE_OWNER_REPLY_REQUIRED/);
  f.display(prepared.review_text); assert.match(f.prompt("确认好了"), /尚未正式写入/); f.commit();
  const after = f.service.get(f.p.project_id); assert.equal(after.model_version, before.model_version + 3);
  assert.equal(after.items.find(i => i.id === decision.id)!.decision_detail!.owner_selection, "SAME_ENTITY");
  assert.ok(["REQ-CLOSE-A", "REQ-CLOSE-B", decision.id].every(id => after.items.find(i => i.id === id)!.status === "CONFIRMED"));
  const applied = f.service.history(f.p.project_id).slice(-3);
  assert.ok(applied.every(e => e.actor === "owner" && "owner_action" in e.command && /^codex-user-prompt:/u.test(e.command.owner_action.source_ref.ref)));
  f.commit(); assert.equal(f.service.history(f.p.project_id).length, events + 3);
  assert.equal(readSingle(f.directory, session)!.commands, null);
});

test("a later review approves only the new action and reuses prior Owner decisions", t => {
  const f = fixture(t);
  const original = "Prior scope wording already approved.";
  f.add("REQ-CLOSE-PRIOR", original);
  f.display(f.prepare([f.args("REQ-CLOSE-PRIOR")]).review_text);
  f.prompt("确认好了");
  f.commit();
  const prior = f.service.get(f.p.project_id).items.find(i => i.id === "REQ-CLOSE-PRIOR");

  f.add("REQ-CLOSE-NEW", "A new scoped rule for this revision.");
  const events = f.service.history(f.p.project_id).length;
  const duplicate = {...f.args("REQ-CLOSE-PRIOR"), idempotency_key: "repeat-prior-confirmation"};
  assert.throws(() => f.prepare([duplicate]), /ALREADY_CONFIRMED/);
  assert.throws(() => f.prepare([{...duplicate, fingerprint: "0".repeat(64)}, f.args("REQ-CLOSE-NEW")]), /FINGERPRINT_MISMATCH/);
  const newOnly = f.args("REQ-CLOSE-NEW");
  const prepared = f.prepare([duplicate, newOnly]);
  assert.match(prepared.review_text, /本次 1 项/);
  assert.match(prepared.review_text, /### 1\. REQ-CLOSE-NEW/);
  assert.equal(f.prepare([newOnly]).review_id, prepared.review_id);
  assert.ok(!prepared.review_text.includes(original));
  f.display(prepared.review_text);
  f.prompt("确认好了");
  f.commit();

  const items = f.service.get(f.p.project_id).items;
  assert.deepEqual(items.find(i => i.id === "REQ-CLOSE-PRIOR"), prior);
  assert.equal(items.find(i => i.id === "REQ-CLOSE-NEW")?.status, "CONFIRMED");
  assert.equal(f.service.history(f.p.project_id).length, events + 1);
});

test("scope adoption can precede its explicit risk disposition without weakening the scope confirmation gate", t => {
  const f = fixture(t); f.add("REQ-BILL", "Provide a payment billing ledger.");
  const p = f.service.get(f.p.project_id), risk = evaluateRisk(p).findings.find(i => i.scope_ids.includes("REQ-BILL"))!;
  assert.ok(risk);
  const resolve = {schema_version: "0.1.0", project_id: p.project_id, expected_version: p.model_version, idempotency_key: "risk",
    operation: "xmi_mode_override_resolve", override_id: risk.override_id, resolution: "UPGRADE_SCOPE", rationale: "Keep this financial scope at its required depth.", intent: "RESOLVE_OVERRIDE"};
  assert.throws(() => f.prepare([resolve, f.args("REQ-BILL")]), /MODE_OVERRIDE_SCOPE_NOT_CONFIRMED/);
  const prepared = f.prepare([f.args("REQ-BILL"), resolve]); assert.ok(prepared.review_text.includes("Keep this financial scope"));
  f.display(prepared.review_text); f.prompt("确认好了"); f.commit();
  assert.equal(f.service.get(p.project_id).delivery_policy!.risk_overrides.find(r => r.id === risk.override_id)!.status, "CONFIRMED");
});

test("a ready blueprint and an explicit rejection can be reviewed together; changed blueprint dependencies are not waived", t => {
  const f = fixture(t); f.add("REQ-DISCARD");
  const candidate = new SolutionService().propose(f.service.get(f.p.project_id), source); candidate.id = "BLUEPRINT-CLOSE"; candidate.blueprint_detail!.blueprint_id = candidate.id;
  f.run({kind: "CANDIDATE_EXTRACTED", candidate});
  const reject = {...f.args("REQ-DISCARD"), operation: "xmi_item_reject", intent: "REJECT", reason: "Outside this version."};
  const prepared = f.prepare([{...f.args(candidate.id), solution_disposition: "APPROVE_BLUEPRINT"}, reject]);
  assert.match(prepared.review_text, /批准采用这份技术方案/); assert.match(prepared.review_text, /Outside this version/);
  f.display(prepared.review_text); f.prompt("确认好了"); f.commit();
  assert.equal(f.service.get(f.p.project_id).items.find(i => i.id === candidate.id)!.blueprint_detail!.owner_disposition, "APPROVED");
  const g = fixture(t); g.add("REQ-NEW-FACT");
  const next = new SolutionService().propose(g.service.get(g.p.project_id), source); next.id = "BLUEPRINT-STALE"; next.blueprint_detail!.blueprint_id = next.id;
  g.run({kind: "CANDIDATE_EXTRACTED", candidate: next});
  assert.throws(() => g.prepare([{...g.args(next.id), solution_disposition: "APPROVE_BLUEPRINT"}, g.args("REQ-NEW-FACT")]), /BATCH_BLUEPRINT_DEPENDENCY_CHANGED/);
});

test("mode change is explicit and first; duplicates, foreign versions, proposals and unchosen decisions do not prepare", t => {
  const f = fixture(t); f.add("REQ-CLOSE"); const p = f.service.get(f.p.project_id), reason = "A product-level specification target.";
  const mode = {schema_version: "0.1.0", project_id: p.project_id, expected_version: p.model_version, idempotency_key: "mode",
    operation: "xmi_delivery_mode_select", mode: "PRODUCT_GRADE", reason, fingerprint: modeFingerprint(p, "PRODUCT_GRADE", reason), intent: "SELECT_MODE", change: "UPGRADE"};
  assert.throws(() => f.prepare([f.args("REQ-CLOSE"), mode]), /BATCH_MODE_MUST_BE_FIRST/);
  assert.throws(() => f.prepare([f.args("REQ-CLOSE"), f.args("REQ-CLOSE")]), /BATCH_DUPLICATE_TARGET/);
  assert.throws(() => f.prepare([{...f.args("REQ-CLOSE"), project_id: "XMI-OTHER"}]), /VERSION_CONFLICT/);
  assert.throws(() => f.prepare([]), /BATCH_REVIEW_SIZE_INVALID/);
  const prepared = f.prepare([mode, f.args("REQ-CLOSE")]); f.display(prepared.review_text); f.prompt("确认好了"); f.commit();
  assert.equal(f.service.get(p.project_id).delivery_policy!.effective_mode, "PRODUCT_GRADE");
});

for (const [name, reply, modify] of [["numbered change", "第2项修改，其他同意", false], ["qualified confirmation", "确认好了，但第1项不要", false],
  ["altered display", "确认好了", true]] as const) test(`${name} never grants a partial or altered batch`, t => {
  const f = fixture(t); f.add("REQ-ONE"); f.add("REQ-TWO"); const before = f.service.get(f.p.project_id);
  const prepared = f.prepare([f.args("REQ-ONE"), f.args("REQ-TWO")]); f.display(prepared.review_text);
  if (modify) f.display(prepared.review_text.replace("本次 2 项", "本次 1 项"));
  f.prompt(reply); assert.equal(readSingle(f.directory, session)!.status, "INVALIDATED");
  assert.throws(f.commit, /NATIVE_OWNER_REPLY_REQUIRED/); assert.deepEqual(f.service.get(f.p.project_id), before);
});

test("late transaction failure rolls back every action and receipt; a granted batch may retry", t => {
  const f = fixture(t); f.add("REQ-ONE"); f.add("REQ-TWO"); const before = f.service.get(f.p.project_id), events = f.service.history(f.p.project_id).length;
  const prepared = f.prepare([f.args("REQ-ONE"), f.args("REQ-TWO")]); f.display(prepared.review_text); f.prompt("确认好了");
  const record = readSingle(f.directory, session)!;
  assert.throws(() => f.service.confirmActions({project_id: before.project_id, project_version: before.model_version,
    review_id: prepared.review_id, commands: record.commands}, {type: "owner_action", ref: record.grant_source_ref!.ref}, () => {throw new DomainError("STORAGE_FAILURE");}), /STORAGE_FAILURE/);
  assert.deepEqual(f.service.get(before.project_id), before); assert.equal(f.service.history(before.project_id).length, events);
  f.commit(); assert.equal(f.service.history(before.project_id).length, events + 2);
});

test("50 committed actions recover from a sidecar write failure without another reply or duplicate events", t => {
  const f = fixture(t), ids = Array.from({length: 50}, (_, i) => "REQ-BATCH-" + i);
  for (const id of ids) f.add(id);
  const p = f.service.get(f.p.project_id), requests = ids.map(id => {const item = p.items.find(i => i.id === id)!;
    return {schema_version: "0.1.0", project_id: p.project_id, expected_version: p.model_version, idempotency_key: id,
      operation: "xmi_item_confirm", item_id: id, item_version: item.version, fingerprint: itemFingerprint(item), intent: "CONFIRM"};});
  const prepared = f.prepare(requests); assert.match(prepared.review_text, /本次 50 项/);
  f.display(prepared.review_text); f.prompt("确认好了");
  const before = f.service.history(f.p.project_id).length, original = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (...args: Parameters<typeof fs.renameSync>) => {
    if (String(args[1]).endsWith(session + ".single.json")) throw Object.assign(new Error("sidecar busy"), {code: "EPERM"}); return original(...args);
  }); syncBuiltinESMExports();
  try {assert.throws(f.commit, /sidecar busy/);} finally {mock.mock.restore(); syncBuiltinESMExports();}
  assert.equal(readSingle(f.directory, session)!.status, "GRANTED"); assert.equal(f.service.history(f.p.project_id).length, before + 50);
  f.commit(); assert.equal(f.service.history(f.p.project_id).length, before + 50);
});

test("a competing native prompt revokes a batch during commit and rolls back all domain writes", t => {
  const f = fixture(t); f.add("REQ-ONE"); f.add("REQ-TWO"); const before = f.service.get(f.p.project_id);
  const prepared = f.prepare([f.args("REQ-ONE"), f.args("REQ-TWO")]); f.display(prepared.review_text); f.prompt("确认好了");
  const original = f.service.confirmActions.bind(f.service);
  t.mock.method(f.service, "confirmActions", (...[input, source, validate]: Parameters<ProjectService["confirmActions"]>) => original(input, source, () => {
    assert.throws(() => f.prompt("等等，这批先别确认"), /CHAT_REVIEW_BUSY/); validate();
  }));
  assert.throws(f.commit, /NATIVE_OWNER_REPLY_EXPIRED/); assert.deepEqual(f.service.get(f.p.project_id), before);
});

test("new reply and a later module list invalidate the whole pending batch", t => {
  const f = fixture(t); f.add("REQ-ONE"); f.add("REQ-TWO");
  const prepared = f.prepare([f.args("REQ-ONE"), f.args("REQ-TWO")]); f.display(prepared.review_text); f.prompt("确认好了");
  f.prompt("等等，我还要改"); assert.equal(readSingle(f.directory, session)!.status, "INVALIDATED"); assert.throws(f.commit, /NATIVE_OWNER_REPLY_REQUIRED/);
  f.prepare([f.args("REQ-ONE"), f.args("REQ-TWO")]);
  createModuleReviewHost(f.directory, session, f.db, f.service).prepare(f.service.get(f.p.project_id), "Closing");
  assert.equal(readSingle(f.directory, session)!.commands, null);
});

test("MCP exposes a closed single-or-batch contract, uses no form, and refuses forged authority/mixed forms", async t => {
  const f = fixture(t); f.add("REQ-ONE"); f.add("REQ-TWO");
  const server = createXmiServer(f.service, {singleReview: f.router}), client = new Client({name: "closing-fixture", version: "1"}, {capabilities: {}});
  const [a, b] = InMemoryTransport.createLinkedPair(); await server.connect(a); await client.connect(b); t.after(async () => {await client.close(); await server.close();});
  const p = f.service.get(f.p.project_id), args = {schema_version: "0.1.0", project_id: p.project_id, expected_version: p.model_version,
    session_id: session, requests: [f.args("REQ-ONE"), f.args("REQ-TWO")]};
  const validate = new Ajv2020({strict: false, validateFormats: false}).compile(toolDescriptors.find(t => t.name === "xmi_item_review_prepare")!.inputSchema);
  assert.ok(validate(args));
  for (const extra of [{request: f.args("REQ-ONE")}, {approved: true}, {actor: "owner"}, {requests: Array(51).fill(f.args("REQ-ONE"))}]) {
    assert.equal(validate({...args, ...extra}), false); assert.equal(inputs.xmi_item_review_prepare.safeParse({...args, ...extra}).success, false);
  }
  const result = await client.callTool({name: "xmi_item_review_prepare", arguments: args}); assert.ok(outputs.xmi_item_review_prepare.safeParse(result.structuredContent).success);
  const value = result.structuredContent as {ok: boolean; data: {action: string; review_text: string; review_id: string}};
  assert.equal(value.ok, true); assert.equal(value.data.action, "BATCH"); f.display(value.data.review_text); f.prompt("确认好了");
  const committed = await client.callTool({name: "xmi_item_review_commit", arguments: {schema_version: "0.1.0", project_id: p.project_id,
    expected_version: p.model_version, session_id: session, review_id: value.data.review_id}});
  const receipt = committed.structuredContent as {ok: boolean; data: Record<string, unknown>};
  assert.equal(receipt.ok, true);
  assert.equal(receipt.data.post_commit_validation, undefined);
});

for (const withBlueprint of [true, false]) {
  test(`final native batch reports application and same-turn validation (blueprint=${withBlueprint})`, async t => {
    const f = fixture(t, withBlueprint);
    f.add("REQ-FINAL");
    const before = f.service.get(f.p.project_id);
    const priorItems = before.items.filter(item => item.status === "CONFIRMED");
    const beforeEvents = f.service.history(before.project_id).length;
    const sessions = join(f.directory, "sessions"), date = join(sessions, "2026", "11", "23");
    mkdirSync(date, {recursive: true});
    writeFileSync(join(date, `rollout-${session}.jsonl`), JSON.stringify({type: "session_meta", payload: {id: session}}) + "\n");
    const reviewer = new DocumentReviewRunner({directory: join(f.directory, "reviews"), sessions, native: f.directory});
    f.disposers.push(() => reviewer.close());
    const server = createXmiServer(f.service, {singleReview: f.router, hostSpecReview: reviewer});
    const client = new Client({name: "finalization-fixture", version: "1"}, {capabilities: {}});
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    t.after(async () => {await client.close(); await server.close();});
    const binding = {schema_version: "0.1.0", project_id: before.project_id, expected_version: before.model_version, session_id: session};
    const request = f.args("REQ-FINAL");
    const args = {...binding, requests: [request], validate_after_commit: true};
    const validate = new Ajv2020({strict: false, validateFormats: false}).compile(toolDescriptors.find(tool => tool.name === "xmi_item_review_prepare")!.inputSchema);
    assert.ok(validate(args));
    assert.equal(validate({schema_version: "0.1.0", session_id: session, request, validate_after_commit: true}), false);
    const prepared = await client.callTool({name: "xmi_item_review_prepare", arguments: args});
    assert.ok(outputs.xmi_item_review_prepare.safeParse(prepared.structuredContent).success);
    const {data} = prepared.structuredContent as {data: {review_id: string; review_text: string}};
    assert.match(data.review_text, /同一轮自动校验写入后的版本/u);
    type Receipt = {model_version: number; post_commit_validation: {ok: true; data: {model_version: number; detail?: "summary";
      validation: {package_valid: boolean}}} | {ok: false; error: {code: string}};
      post_commit_review?: {ok: boolean; data?: {state: string; run_id: string; model_version: number; host_job: unknown}}};
    const commit = async (summary = true) => {
      const result = await client.callTool({name: "xmi_item_review_commit", arguments: {...binding, review_id: data.review_id,
        ...(summary ? {validation_detail: "summary"} : {})}});
      assert.ok(outputs.xmi_item_review_commit.safeParse(result.structuredContent).success);
      return result.structuredContent as {ok: true; data: Receipt} | {ok: false};
    };
    const unauthorized = await commit();
    assert.equal(unauthorized.ok, false);
    assert.equal(f.service.history(before.project_id).length, beforeEvents);
    f.display(data.review_text);
    f.prompt("确认好了");
    const committed = await commit();
    assert.ok(committed.ok);
    const receipt = committed.data;
    assert.equal(receipt.model_version, before.model_version + 1);
    const validation = receipt.post_commit_validation;
    if (withBlueprint) {
      assert.ok(validation.ok);
      assert.equal(validation.data.detail, "summary");
      assert.equal(validation.data.model_version, receipt.model_version);
      assert.equal(validation.data.validation.package_valid, true);
      assert.equal(receipt.post_commit_review?.ok, true);
      assert.equal(receipt.post_commit_review?.data?.model_version, receipt.model_version);
      assert.equal(receipt.post_commit_review?.data?.state, "AWAITING_AGENT");
      assert.ok(receipt.post_commit_review?.data?.host_job);
    } else {
      assert.ok(!validation.ok);
      assert.equal(validation.error.code, "XSPEC_BLUEPRINT_REQUIRED");
      assert.equal(receipt.post_commit_review, undefined);
    }
    assert.equal(readSingle(f.directory, session)?.status, "APPLIED");
    const after = f.service.get(before.project_id);
    assert.equal(after.items.find(item => item.id === "REQ-FINAL")?.status, "CONFIRMED");
    assert.deepEqual(after.items.filter(item => priorItems.some(prior => prior.id === item.id)), priorItems);
    assert.equal(f.service.history(before.project_id).length, beforeEvents + 1);
    const retried = await commit(false);
    assert.equal(retried.ok, true);
    if (retried.ok) assert.equal(retried.data.post_commit_review?.data?.run_id, receipt.post_commit_review?.data?.run_id);
    if (retried.ok && retried.data.post_commit_validation.ok) assert.equal(retried.data.post_commit_validation.data.detail, undefined);
    assert.equal(f.service.history(before.project_id).length, beforeEvents + 1);

    f.add("REQ-AFTER-FINAL");
    const stale = await commit();
    assert.ok(stale.ok);
    const staleReceipt = stale.data;
    assert.equal(staleReceipt.model_version, receipt.model_version);
    assert.ok(!staleReceipt.post_commit_validation.ok);
    assert.equal(staleReceipt.post_commit_validation.error.code, "PROJECT_VERSION_CONFLICT");
    assert.equal(f.service.history(before.project_id).length, beforeEvents + 2);
  });
}
