import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import assert from "node:assert/strict";
import { existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import test from "node:test";
import { createAutomaticXSpecRouter } from "../apps/local-module-review/automatic-xspec.ts";
import { processUserPrompt } from "../apps/local-module-review/hook.ts";
import { formalReviewBinding,FormalReviewReceipts } from "../apps/mcp-server/formal-review-receipt.ts";
import { createXmiServer } from "../apps/mcp-server/server.ts";
import { AuditService } from "../packages/core/audit-service.ts";
import { ProjectService } from "../packages/core/project-service.ts";
import { buildReviewBundle } from "../packages/core/spec-review-service.ts";
import { fingerprint } from "../packages/core/validation.ts";
import type { Project } from "../packages/shared-types/domain.ts";
import { MemoryProjectStore } from "../packages/storage/memory.ts";
import { reviewProjectService } from "./fixtures/spec-review-project.ts";

const session = "00000000-0000-4000-8000-000000000001";
const first = "00000000-0000-4000-8000-000000000002";
const second = "00000000-0000-4000-8000-000000000003";
const enable = "使用 XMi 自动输出本地 XSpec";
const draft = {goal: "捡到钥匙，打开迷宫的门。", presentation: "2D", questions: [],
  first_version: [{show: "拿到钥匙后才能开门过关。", check: "没钥匙时门关着，捡到钥匙后显示过关。"}],
  flow: {steps: [{id: "start", label: "进入迷宫", kind: "START"}, {id: "door", label: "带着钥匙吗？", kind: "CHOICE"},
    {id: "find", label: "继续找钥匙", kind: "ACTION"}, {id: "exit", label: "开门过关", kind: "OUTCOME"}],
  edges: [{from: "start", to: "door"}, {from: "door", to: "exit", label: "是"}, {from: "door", to: "find", label: "否"},
    {from: "find", to: "door"}, {from: "find", to: "door"}]}};
const replies = [draft.goal, draft.presentation, draft.first_version[0]!.show, draft.first_version[0]!.check,
  ...draft.flow.steps.map(step => step.label)].join("\n");

async function fixture(t: TestContext, service: ProjectService, project: Project, formalReviews?: FormalReviewReceipts) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "xmi-auto-xspec-"))), directory = join(root, ".xmi", "review-fixture");
  mkdirSync(directory, {recursive: true});
  writeFileSync(join(root, ".xmi", "project.json"), JSON.stringify({schema_version: "XMI-LOCAL-PROJECT/1",
    project_id: project.project_id, create_hash: fingerprint(project.project_id), database: "xmi-state.sqlite"}));
  const router = createAutomaticXSpecRouter(directory, root, session);
  const server = createXmiServer(service, {automaticXspec: router, projectDirectory: root, formalReviews});
  const client = new Client({name: "automatic-xspec-fixture", version: "1"});
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a); await client.connect(b);
  t.after(async () => {
    await client.close();
    await server.close();
    assert(realpathSync.native(root).startsWith(realpathSync.native(tmpdir())));
    rmSync(root, {recursive: true, force: true});
  });
  const call = async (extra: object = {}) => JSON.parse(JSON.stringify((await client.callTool({
    name: "xmi_generate_xspec", arguments: {schema_version: "0.1.0", project_id: project.project_id,
      expected_version: project.model_version, session_id: session, ...extra},
  })).structuredContent));
  const prompt = (turn_id: string, text: string) => processUserPrompt({hook_event_name: "UserPromptSubmit",
    session_id: session, turn_id, cwd: root, prompt: text}, directory);
  return {root, directory, call, prompt, client};
}

test("key maze automatically audits and publishes after the last interview answer, with no confirmation tool call", async t => {
  const store = new MemoryProjectStore(), service = new ProjectService(store);
  t.after(() => store.close());
  const project = service.create({title: "钥匙迷宫", idea: draft.goal, idempotency_key: "maze", profile: "digital-game-v0",
    source_ref: {type: "conversation_turn", ref: "fixture:maze"}});
  const f = await fixture(t, service, project);
  const args = {interview: {draft, answers: [{turn_id: second, text: replies}]}};
  assert((await f.client.listTools()).tools.some(tool => tool.name === "xmi_generate_xspec"));
  assert.equal((await f.call(args)).error.code, "AUTOMATIC_OUTPUT_AUTHORIZATION_REQUIRED");
  assert.equal((await f.call({...args, approval: true})).error.code, "INVALID_ARGUMENTS");
  f.prompt(first, "请复述「" + enable + "」");
  assert.equal((await f.call(args)).error.code, "AUTOMATIC_OUTPUT_AUTHORIZATION_REQUIRED");
  f.prompt(first, enable);
  assert.match(f.prompt(second, replies), /xmi_generate_xspec/u);
  assert.equal((await f.call({interview: {...args.interview, answers: [{turn_id: second, text: replies + "付费才能开门"}]}})).error.code,
    "AUTOMATIC_INTERVIEW_SOURCE_REQUIRED");
  assert.equal((await f.call({interview: {...args.interview, draft: {...draft, goal: "改成联网对战"}}})).error.code,
    "AUTOMATIC_INTERVIEW_SOURCE_REQUIRED");
  const delivery = await f.call(args);
  assert.equal(delivery.ok, true, JSON.stringify(delivery));
  assert.equal(delivery.data.state, "WRITTEN", JSON.stringify(delivery));
  assert.equal(delivery.data.achieved_level, "PROTOTYPE_READY");
  assert.equal(delivery.data.review, "LOCAL_PASS");
  assert.equal(delivery.data.file_count, 16);
  const manifest = JSON.parse(readFileSync(join(delivery.data.package_directory, "manifest.json"), "utf8"));
  assert.equal(manifest.producer_evidence.source_coverage, "COMPLETE");
  assert.match(manifest.producer_evidence.mode_selection.event.owner_source_ref.ref, /:automatic-xspec:/u);
  assert.deepEqual((await f.call(args)).data, {...delivery.data, reused: true});
  assert.deepEqual(service.get(project.project_id), project);
  f.prompt("00000000-0000-4000-8000-000000000004", "停用 XMi 自动输出");
  assert.equal((await f.call(args)).error.code, "AUTOMATIC_OUTPUT_AUTHORIZATION_REQUIRED");
});

test("an authorized existing project stays blocked with local-only authority, then resumes on an exact verified receipt", async t => {
  const {store, service, project} = reviewProjectService();
  t.after(() => store.close());
  const proofs = realpathSync.native(mkdtempSync(join(tmpdir(), "xmi-auto-proofs-")));
  t.after(() => rmSync(proofs, {recursive: true, force: true}));
  const receipts = new FormalReviewReceipts(proofs);
  const f = await fixture(t, service, project, receipts);
  f.prompt(first, enable);
  const delivery = await f.call();
  assert.equal(delivery.ok, true, JSON.stringify(delivery));
  assert.equal(delivery.data.state, "BLOCKED");
  assert.equal(delivery.data.review, "UNAVAILABLE");
  assert.equal(delivery.data.readiness, "NOT_READY_M8");
  assert.equal(delivery.data.file_count, 0);
  assert(delivery.data.issue_codes.includes("FORMAL_REVIEW_AUTHORIZATION_REQUIRED"));
  assert.equal(existsSync(join(f.root, "docs", "xspec")), false);
  assert.equal((await f.call()).data.reused, true);
  const bundle = buildReviewBundle(project, undefined, service), binding = formalReviewBinding(bundle), hash = "5".repeat(64);
  receipts.publish({schema_version: "XMI-WINDOWS-FORMAL-SPEC-REVIEW/1", binding, completed_at: new Date().toISOString(),
    executable_sha256: hash, isolation: {kind: "WINDOWS_APPCONTAINER_AND_TOOL_FREE_HOST", evidence_sha256: hash},
    native: {thread_id: "fixture", turn_id: "fixture", message_id: "fixture", model: "fixture", response_sha256: hash},
    response: {schema_version: "XMI-REVIEW-RESPONSE/1", bundle_sha256: bundle.bundle_sha256, covered_ids: bundle.required_ids,
      covered_files: bundle.candidate.files.map(file => file.path), scope_requirements: bundle.scope_requirements,
      findings: [], unresolved_ids: []}}, bundle, () => project, service);
  const resumed = await f.call();
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resumed.data.reused, false);
  assert.equal(resumed.data.review, "PASS");
  assert.equal(resumed.data.issue_codes.includes("FORMAL_REVIEW_AUTHORIZATION_REQUIRED"), false);
  assert.equal(resumed.data.issue_codes.includes("GATE_103"), false);
  if (resumed.data.state === "WRITTEN") {
    assert.equal(resumed.data.file_count, 16);
    const target = join(resumed.data.package_directory, "READINESS-REPORT.md");
    writeFileSync(target, "changed");
    assert.equal((await f.call()).error.code, "XSPEC_EXPORT_PACKAGE_MISMATCH");
  }
});

test("the automatic task polls one formal attempt and only reopens its cached failure on a runtime change", async t => {
  const {store, service, project} = reviewProjectService();
  t.after(() => store.close());
  const f = await fixture(t, service, project);
  const router = createAutomaticXSpecRouter(f.directory, f.root, session);
  f.prompt(first, enable + "，允许把规格交给本机配置的 Codex 模型正式复审");
  let started = 0, checked = 0, finished = false, runtime = "before-update";
  const run = () => router.run(service, {project_id: project.project_id, expected_version: project.model_version, session_id: session}, {
    audit: model => {checked++; return new AuditService().run(model);},
    auditEvidence: report => ({audit_run_id: report.audit_run_id, audit_status: "UNAVAILABLE", isolation_status: report.isolation_status,
      assurance_level: report.assurance_level, blocking_finding_count: 0}),
    queue: () => {started++; finished = false; return true;}, hasFormal: () => false, formalFinished: () => finished,
    reviewRuntime: () => runtime, cancelled: () => false,
  });
  assert.equal(run().state, "CHECKING");
  assert.equal(run().state, "CHECKING");
  assert.equal(started, 1);
  assert.equal(checked, 1);
  finished = true;
  const candidate = run();
  assert.equal(candidate.state, "BLOCKED");
  assert.equal(candidate.readiness, "NOT_READY_M8");
  assert.equal(candidate.package_directory, null);
  assert.equal(run().reused, true);
  assert.equal(started, 1);
  assert.equal(checked, 2);
  runtime = "after-update";
  assert.equal(run().state, "CHECKING");
  assert.equal(run().state, "CHECKING");
  assert.equal(started, 2);
  finished = true;
  assert.equal(run().state, "BLOCKED");
  assert.equal(run().reused, true);
  assert.equal(started, 2);
});
