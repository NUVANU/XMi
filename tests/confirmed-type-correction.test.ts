import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import assert from "node:assert/strict";
import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSingleReviewRouter } from "../apps/local-module-review/single.ts";
import { createXmiServer } from "../apps/mcp-server/server.ts";
import { AuditService } from "../packages/core/audit-service.ts";
import { evaluateRisk } from "../packages/core/completeness-service.ts";
import { ProjectService,replay } from "../packages/core/project-service.ts";
import { fingerprint,itemFingerprint } from "../packages/core/validation.ts";
import { XSpecService } from "../packages/core/xspec-service.ts";
import { SqliteProjectStore } from "../packages/storage/sqlite.ts";
import { reviewProjectService } from "./fixtures/spec-review-project.ts";

const name = "xmi_confirmed_item_type_correct";
type ToolResult = {ok: boolean; data?: unknown; error?: {code: string}};
const source = {type: "conversation_turn", ref: "fixture:scope"} as const;
const owner = {type: "owner_action", ref: "fixture:exact-original-confirmation"} as const;
const derived = [
  {id: "PERM-FIXTURE-ACCESS", type: "permission_rule", quote: "只有当前组织的获准成员可以查看本地样例。"},
  {id: "CONSTRAINT-FIXTURE-ACCESS", type: "constraint", quote: "未分级的合成资料应留在测试工作区。"},
  {id: "INT-FIXTURE-ACCESS", type: "integration", quote: "只通过现有本地模拟接口提交合成记录。", tags: ["external-data"]},
] as const;
const statement = "用原有入口导入和查看本地合成资料。" + derived.map(row => row.quote).join("");

function syntheticCase(mode?: "FAST_DEVELOPMENT" | "PRODUCT_GRADE", regulatedQuote?: string, launchScope?: string) {
  const seed = reviewProjectService(mode), {service} = seed;
  let p = seed.project;
  const apply = (command: unknown, actor: "agent" | "owner" = "agent") =>
    p = service.execute({project_id: p.project_id, expected_version: p.model_version, idempotency_key: "fixture-" + p.model_version, command}, actor);
  const target = "REQ-LEGACY-ACCESS";
  const original = regulatedQuote ? statement.replace(derived[1].quote, regulatedQuote) : statement;
  apply({kind: "CANDIDATE_EXTRACTED", candidate: {id: target, type: "decision", status: "PROPOSED", priority: "P1", statement: original,
    source_refs: [source], tags: ["data-sensitivity", "external-data"], links: ["FLOW-REVIEW"]}});
  const confirm = (id: string) => {
    apply({kind: "ITEM_CONFIRMED", item_id: id, fingerprint: itemFingerprint(p.items.find(row => row.id === id)!),
      owner_action: {intent: "CONFIRM", source_ref: owner}}, "owner");
    return service.history(p.project_id).at(-1)!;
  };
  const approval = confirm(target);
  if (launchScope) {
    for (const candidate of [
      {id: "GOAL-LEGACY-ACCESS", type: "goal", statement: "Let approved members find their records more easily.", tags: ["outcome"]},
      {id: "LAN-LEGACY-ACCESS", type: "constraint", statement: launchScope, tags: ["scope", "module:fixture"]},
    ]) {
      apply({kind: "CANDIDATE_EXTRACTED", candidate: {...candidate, status: "PROPOSED", source_refs: [source]}});
      confirm(candidate.id);
    }
  }
  const criterionId = "AC-LEGACY-ACCESS";
  apply({kind: "CANDIDATE_EXTRACTED", candidate: {id: criterionId, type: "acceptance_criterion", status: "PROPOSED",
    statement: "On the local fixture, an allowed member sees the imported record and an unauthorized member is refused.",
    links: [target], source_refs: [source]}});
  confirm(criterionId);
  const draftId = "PENDING-FIXTURE";
  apply({kind: "CANDIDATE_EXTRACTED", candidate: {id: draftId, type: "decision", status: "PROPOSED", statement, source_refs: [source]}});
  return {...seed, project: p, item: p.items.find(row => row.id === target)!, criterionId, draftId, approval};
}

test("native correction is atomic, preserves the event chain and compiles the actual package with inherited proof", async t => {
  const seed = syntheticCase(), history = seed.service.history(seed.project.project_id);
  seed.store.close();
  const directory = mkdtempSync(join(tmpdir(), "xmi-confirmed-type-")), path = join(directory, "state.sqlite");
  const store = new SqliteProjectStore(path), service = new ProjectService(store);
  store.transaction(tx => {for (const event of history) tx.append(event); tx.save(seed.project);});
  const historicalEvents = service.history(seed.project.project_id);
  const router = createSingleReviewRouter(directory, path, undefined, service);
  const server = createXmiServer(service, {singleReview: router});
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({name: "confirmed-classification-fixture", version: "1"});
  await server.connect(a); await client.connect(b);
  t.after(async () => {await client.close(); await server.close(); store.close(); rmSync(directory, {recursive: true, force: true});});
  const tool = (await client.listTools()).tools.find(row => row.name === name);
  assert.equal(tool?.annotations?.readOnlyHint, false);
  assert.equal(tool?.annotations?.destructiveHint, false);

  const before = service.get(seed.project.project_id), projectId = before.project_id, item = seed.item;
  const xspec = new XSpecService(undefined, service);
  assert.throws(() => xspec.compile(before), {code: "XSPEC_DECISION_SELECTION_REQUIRED"});
  const request = {schema_version: "0.1.0", project_id: projectId, expected_version: before.model_version, idempotency_key: "repair-atomic",
    item_id: item.id, item_version: item.version, fingerprint: itemFingerprint(item),
    confirmation_event_id: seed.approval.event_id, confirmation_event_sha256: seed.approval.hash, derived: derived.map(row => ({...row}))};
  const call = async (changes: object = {}) =>
    (await client.callTool({name, arguments: {...request, ...changes}})).structuredContent as ToolResult;
  const noWrite = async (changes: object, code: string) => {
    const result = await call(changes);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error?.code, code);
    assert.deepEqual(service.history(projectId), historicalEvents);
    assert.deepEqual(service.get(projectId), before);
  };
  await noWrite({expected_version: before.model_version - 1}, "PROJECT_VERSION_CONFLICT");
  await noWrite({item_version: 1}, "ITEM_VERSION_CONFLICT");
  await noWrite({fingerprint: "a".repeat(64)}, "FINGERPRINT_MISMATCH");
  await noWrite({confirmation_event_sha256: "b".repeat(64)}, "ORIGINAL_CONFIRMATION_MISMATCH");
  await noWrite({confirmation_event_id: history[0]!.event_id}, "ORIGINAL_CONFIRMATION_MISMATCH");
  await noWrite({item_id: seed.draftId}, "CONFIRMED_UNSTRUCTURED_DECISION_REQUIRED");
  await noWrite({statement: "changed"}, "INVALID_ARGUMENTS");
  await noWrite({derived: [...derived.slice(0, 2), {...derived[2], quote: "通过现有本地模拟接口提交合成记录。"}]},
    "TYPE_CORRECTION_QUOTE_NOT_EXACT_SENTENCE");
  await noWrite({derived: [...derived.slice(0, 2), {...derived[2], id: seed.criterionId}]}, "DUPLICATE_ITEM_ID");
  await noWrite({derived: [{...derived[0], tags: ["external-data"]}]}, "TYPE_CORRECTION_TAG_OUTSIDE_SOURCE");
  await noWrite({derived: [{...derived[0], tags: ["admin-access"]}]}, "TYPE_CORRECTION_TAG_OUTSIDE_SOURCE");

  const committed = await call();
  assert.equal(committed.ok, true, JSON.stringify(committed));
  const receipt = committed.data as {model_version: number; current_model_version: number; reused: boolean; correction_event_id: string;
    affected_items: {id: string; version: number}[]; blueprint_binding: string; original_confirmation: {event_id: string; confirmed_at: string}};
  assert.equal(receipt.blueprint_binding, "REFRESH_AVAILABLE");
  assert.equal(receipt.model_version, before.model_version + 1);
  assert.equal(receipt.current_model_version, receipt.model_version);
  assert.equal(receipt.original_confirmation.event_id, seed.approval.event_id);
  assert.equal(receipt.original_confirmation.confirmed_at, item.confirmed_at);
  assert.deepEqual(receipt.affected_items.map(row => row.id), [item.id, ...derived.map(row => row.id)]);
  const next = service.get(projectId), events = service.history(projectId);
  assert.deepEqual(events.slice(0, -1), historicalEvents);
  assert.equal(events.at(-1)?.actor, "agent");
  assert.equal(events.at(-1)?.event_id, receipt.correction_event_id);
  assert.deepEqual(replay(events), next);
  const original = next.items.find(row => row.id === item.id)!;
  assert.deepEqual(original, {...item, type: "functional_requirement", version: item.version + 1, updated_at: next.updated_at});
  assert.deepEqual(next.items.find(row => row.id === seed.criterionId), before.items.find(row => row.id === seed.criterionId));
  for (const derivedItem of derived) {
    const confirmed = next.items.find(row => row.id === derivedItem.id)!;
    assert.equal(confirmed.statement, derivedItem.quote);
    assert.equal(confirmed.confirmed_at, item.confirmed_at);
    assert.equal(confirmed.confirmed_by, item.confirmed_by);
    assert.deepEqual(confirmed.links, [item.id]);
  }
  assert.deepEqual(next.items.find(row => row.id === derived[2].id)?.tags, ["external-data"]);
  // Even a re-hashed tail cannot reuse an unrelated confirmation.
  const {hash: previousHash, ...tail} = structuredClone(events.at(-1)!);
  assert.equal(fingerprint(tail), previousHash);
  assert(tail.command.kind === "CONFIRMED_ITEM_TYPE_CORRECTED");
  tail.command.confirmation_event_id = history[0]!.event_id;
  assert.throws(() => replay([...historicalEvents, {...tail, hash: fingerprint(tail)}]), {code: "ORIGINAL_CONFIRMATION_MISMATCH"});
  const retry = await call();
  assert.deepEqual(retry.data, {...receipt, reused: true});
  assert.deepEqual(service.history(projectId), events);
  const reused = await call({derived: []});
  assert.equal(reused.error?.code, "IDEMPOTENCY_KEY_REUSED");

  const artifact = xspec.compile(next), check = xspec.validate(next, artifact);
  assert.equal(check.package_valid, true, JSON.stringify(check.errors));
  assert.equal(artifact.files.length, 16);
  const manifest = JSON.parse(artifact.files.find(file => file.path === "manifest.json")!.content);
  const proof = manifest.producer_evidence.item_confirmations as {item_id: string; event: {event_id: string}}[];
  for (const id of [item.id, ...derived.map(row => row.id)]) assert.equal(proof.find(row => row.item_id === id)?.event.event_id, seed.approval.event_id);
  assert.equal(new AuditService().run(next).independent_review_status, "UNAVAILABLE");
  assert.equal(check.readiness_evaluation.hard_gate_ready, false);
  const priorBlueprint = next.items.find(row => row.type === "solution_blueprint")!;
  const rebound = service.refreshApprovedBlueprint(projectId, next.model_version, "refresh-existing");
  const reboundBlueprint = rebound.items.find(row => row.id === priorBlueprint.id)!;
  assert.equal(reboundBlueprint.confirmed_at, priorBlueprint.confirmed_at);
  assert.equal(reboundBlueprint.statement, priorBlueprint.statement);
  assert.deepEqual(reboundBlueprint.blueprint_detail?.options, priorBlueprint.blueprint_detail?.options);
  assert.notEqual(reboundBlueprint.blueprint_detail?.feasibility_fingerprint, priorBlueprint.blueprint_detail?.feasibility_fingerprint);
  const laterRetry = await call();
  assert.deepEqual(laterRetry.data, {...receipt, reused: true, current_model_version: rebound.model_version});
});

test("generic MCP clients and generic project commands cannot run the correction directly", async t => {
  const {service, store, project} = syntheticCase(), server = createXmiServer(service);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({name: "generic-fixture", version: "1"});
  await server.connect(a); await client.connect(b);
  t.after(async () => {await client.close(); await server.close(); store.close();});
  assert.equal((await client.listTools()).tools.some(tool => tool.name === name), false);
  const result = await client.callTool({name, arguments: {}});
  assert.equal((result.structuredContent as ToolResult).error?.code, "UNKNOWN_TOOL");
  assert.throws(() => service.execute({project_id: project.project_id, expected_version: project.model_version, idempotency_key: "blocked",
    command: {kind: "CONFIRMED_ITEM_TYPE_CORRECTED", item_id: "REQ-LEGACY-ACCESS", item_version: 2, fingerprint: "a".repeat(64),
      confirmation_event_id: "EVENT-SYNTHETIC", confirmation_event_sha256: "b".repeat(64), derived: []}}), {code: "INTERNAL_COMMAND_REQUIRED"});
});

test("a source-bound regulated-data classification can refresh only under the already applicable project mode", t => {
  const quote = "受监管及未分级的合成资料限定在现有测试工作区。";
  for (const mode of ["FAST_DEVELOPMENT", "PRODUCT_GRADE"] as const) {
    const {project, service, approval, store, item} = syntheticCase(mode, quote);
    t.after(() => store.close());
    const {project: corrected, binding} = service.correctConfirmedItemType(project.project_id, project.model_version, "regulated", {
      item_id: item.id, item_version: item.version, fingerprint: itemFingerprint(item),
      confirmation_event_id: approval.event_id, confirmation_event_sha256: approval.hash,
      derived: [derived[0], {...derived[1], quote}, {...derived[2], tags: [...derived[2].tags]}],
    });
    const signal = evaluateRisk(corrected).findings.find(row => row.reason_code === "REGULATED_OR_HIGH_CONSEQUENCE");
    assert(signal);
    assert(signal.scope_ids.includes(item.id));
    assert(signal.scope_ids.includes(derived[1].id));
    const refresh = () => service.refreshApprovedBlueprint(project.project_id, corrected.model_version, "exact-binding");
    if (mode === "PRODUCT_GRADE") {
      assert.equal(signal.status, "SATISFIED_BY_PROJECT_MODE");
      assert.equal(binding, "REFRESH_AVAILABLE");
      assert.equal(refresh().model_version, corrected.model_version + 1);
    } else {
      assert.equal(signal.status, "BLOCKING");
      assert.equal(binding, "TECHNICAL_REVIEW_REQUIRED");
      assert.throws(refresh, {code: "BLUEPRINT_TECHNICAL_REVIEW_REQUIRED"});
    }
  }
});

test("same-batch launch scope and goals can travel with a correction, but a new stack still blocks binding", t => {
  for (const scope of ["The first release includes the existing local record list.", "改用现有云端网关，并删除旧入口。"]) {
    const {project, service, approval, store, item} = syntheticCase("PRODUCT_GRADE", undefined, scope);
    t.after(() => store.close());
    const {binding, project: corrected} = service.correctConfirmedItemType(project.project_id, project.model_version, "scope", {
      item_id: item.id, item_version: item.version, fingerprint: itemFingerprint(item),
      confirmation_event_id: approval.event_id, confirmation_event_sha256: approval.hash, derived: [],
    });
    const refresh = () => service.refreshApprovedBlueprint(project.project_id, corrected.model_version, "exact-binding");
    if (scope.startsWith("The first")) {
      assert.equal(binding, "REFRESH_AVAILABLE");
      assert.equal(refresh().model_version, corrected.model_version + 1);
    } else {
      assert.equal(binding, "TECHNICAL_REVIEW_REQUIRED");
      assert.throws(refresh, {code: "BLUEPRINT_TECHNICAL_REVIEW_REQUIRED"});
    }
  }
});
