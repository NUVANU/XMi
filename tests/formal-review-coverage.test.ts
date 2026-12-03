import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync,readFileSync,rmSync,writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import test from "node:test";
import { formalReviewAnchors } from "../apps/mcp-server/formal-review-anchors.ts";
import { formalReviewBinding,FormalReviewReceipts } from "../apps/mcp-server/formal-review-receipt.ts";
import { createXmiServer } from "../apps/mcp-server/server.ts";
import { expandFormalMaterial } from "../packages/core/formal-review-material.ts";
import { ProjectService } from "../packages/core/project-service.ts";
import type { ReviewBundle } from "../packages/core/spec-review-service.ts";
import { buildReviewBundle,validateReviewResponse } from "../packages/core/spec-review-service.ts";
import { fingerprint,itemFingerprint } from "../packages/core/validation.ts";
import type { Project } from "../packages/shared-types/domain.ts";
import { reviewProjectService,reviewSource } from "./fixtures/spec-review-project.ts";

const hash = "c".repeat(64);
const root = (t: TestContext) => {
  const path = mkdtempSync(join(tmpdir(), "xmi-formal-coverage-"));
  t.after(() => rmSync(path, {recursive: true, force: true}));
  return path;
};
const readFixture = (bundle: ReviewBundle, unresolved_ids: string[] = []) => ({
  schema_version: "XMI-WINDOWS-FORMAL-SPEC-REVIEW/1", binding: formalReviewBinding(bundle), completed_at: new Date().toISOString(),
  executable_sha256: hash, isolation: {kind: "WINDOWS_APPCONTAINER_AND_TOOL_FREE_HOST", evidence_sha256: hash},
  native: {thread_id: "isolated-test", turn_id: "isolated-test", message_id: "isolated-test", model: "offline-fixture", response_sha256: hash},
  response: {schema_version: "XMI-REVIEW-RESPONSE/1", bundle_sha256: bundle.bundle_sha256, covered_ids: bundle.required_ids,
    covered_files: bundle.incremental?.files ?? bundle.candidate.files.map(file => file.path), scope_requirements: bundle.scope_requirements,
    findings: [], unresolved_ids},
});
function revise(service: ProjectService, p: Project, id: string, wording: string) {
  const item = p.items.find(row => row.id === id)!;
  return service.confirmActions({review_id: randomUUID(), project_id: p.project_id, project_version: p.model_version,
    preserve_blueprint_choices: true, commands: [{kind: "ITEM_TEXT_REVISED", item_id: item.id,
      fingerprint: itemFingerprint(item), statement: wording, owner_action: {intent: "REVISE_TEXT", source_ref: reviewSource}}]}, reviewSource, () => {});
}

test("formal delta binds signed baseline, actual changes, linked acceptance, and exact current readiness", async t => {
  const {project, service, store} = reviewProjectService();
  t.after(() => store.close());
  const dir = root(t), receipts = new FormalReviewReceipts(dir);
  const base = buildReviewBundle(project, undefined, service), original = readFixture(base);
  receipts.publish(original, base, () => project, service);
  const current = revise(service, project, "REQ-REVIEW", "Save a note and reload it. Show the saved status after reloading.");
  const prepared = receipts.prepare(current, service), delta = prepared.bundle;
  assert.equal(prepared.receipt, null);
  assert(delta.incremental, JSON.stringify({required: delta.required_ids, size: delta.material_bytes}));
  const focus = delta.incremental;
  assert.equal(focus.baseline.run_id, original.binding.run_id);
  assert(delta.required_ids.includes("REQ-REVIEW"));
  assert(delta.required_ids.includes("AC-REVIEW"));
  assert(!delta.required_ids.includes("SCALE-REVIEW"));
  assert(delta.material_bytes < buildReviewBundle(current, undefined, service).material_bytes);
  assert(delta.incremental.files.includes("FUNCTIONAL-REQUIREMENTS.md"));
  const material = expandFormalMaterial(JSON.parse(delta.material));
  assert(material.candidate_files.some(file => file.path === "FUNCTIONAL-REQUIREMENTS.md" && file.content.includes("Show the saved status")));
  assert(!material.model.items.some(item => item.id === "SCALE-REVIEW"));
  const increment = readFixture(delta);
  assert.throws(() => validateReviewResponse(delta, {...increment.response, covered_ids: ["REQ-REVIEW"]}),
    {code: "SPEC_REVIEW_COVERAGE_INCOMPLETE"});
  assert.throws(() => validateReviewResponse(delta, {...increment.response, covered_files: base.candidate.files.map(file => file.path)}),
    {code: "SPEC_REVIEW_COVERAGE_INCOMPLETE"});
  assert.throws(() => receipts.verifyBundle({...delta, material: delta.material + " altered"}, current, service),
    {code: "SPEC_REVIEW_BUNDLE_INVALID"});
  assert.throws(() => receipts.verifyBundle({...delta, incremental: {...focus, baseline: {...focus.baseline,
    run_id: increment.binding.run_id}}}, current, service), {code: "SPEC_REVIEW_BUNDLE_INVALID"});
  assert.throws(() => receipts.verifyBundle(delta, project, service), {code: "SPEC_REVIEW_STALE"});
  assert.throws(() => receipts.verifyBundle(delta, {...current, project_id: "XMI-OTHER"}, service), {code: "SPEC_REVIEW_STALE"});
  const anchored = formalReviewAnchors(delta), visible = JSON.parse(anchored.text);
  const file = visible.candidate_files.find((row: {path: string}) => row.path === "FUNCTIONAL-REQUIREMENTS.md");
  const anchor = file.content_spans.find((row: [number, string]) => row[1].includes("Show the saved status"))[0];
  assert.equal(anchored.collect({run_id: increment.binding.run_id, response: {...increment.response, findings: [{id: "TEST-WARNING",
    severity: "WARNING", affected_ids: ["REQ-REVIEW"], statement: "The saved status line.",
    suggestion: "Check the existing reload path.", evidence_anchors: [anchor]}]}}, increment.binding.run_id).findings.length, 1);

  const server = createXmiServer(service, {formalReviews: receipts});
  const client = new Client({name: "formal-coverage-test", version: "1"});
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a); await client.connect(b);
  t.after(async () => {await client.close(); await server.close();});
  const readiness = async () => {
    const result = await client.callTool({name: "xmi_readiness_evaluate", arguments: {schema_version: "0.1.0",
      project_id: current.project_id, expected_version: current.model_version}});
    assert(!result.isError, JSON.stringify(result.structuredContent));
    return JSON.parse(JSON.stringify(result.structuredContent)).data;
  };
  assert.equal((await readiness()).audit.independent_review_status, "UNAVAILABLE");
  receipts.publish(increment, delta, () => current, service);
  const checked = await readiness();
  assert.equal(checked.audit.formal_review_coverage.kind, "INCREMENTAL");
  assert.equal(checked.audit.formal_review_coverage.baseline.run_id, original.binding.run_id);
  assert.equal(checked.audit.formal_review_coverage.reviewed_increment.run_id, increment.binding.run_id);
  assert.equal(checked.readiness.mode_gates.find((gate: {gate: number}) => gate.gate === 103).status, "PASS");
  assert.equal(checked.readiness.hard_gates.find((gate: {gate: number}) => gate.gate === 15).status, "FAIL");
  const chained = revise(service, current, "REQ-REVIEW", "Save a note and reload it. Show its saved status and time after reloading.");
  const follow = receipts.prepare(chained, service).bundle;
  assert.equal(follow.incremental?.baseline.run_id, increment.binding.run_id);
  const nextReceipt = readFixture(follow);
  receipts.publish(nextReceipt, follow, () => chained, service);
  assert.equal(receipts.read(chained, service)?.binding.run_id, nextReceipt.binding.run_id);
  const rootReceipt = join(dir, fingerprint({project: project.project_id, snapshot: base.model_sha256}), base.bundle_sha256 + ".json");
  const raw = readFileSync(rootReceipt, "utf8"), altered = JSON.parse(raw);
  altered.receipt.isolation.evidence_sha256 = "b".repeat(64);
  writeFileSync(rootReceipt, JSON.stringify(altered));
  assert.equal(receipts.read(current, {history: () => service.history(project.project_id).filter(e => e.version <= current.model_version)}), null);
  assert.equal(receipts.read(chained, service), null);
});

test("unresolved baseline and material permission changes require full current review", t => {
  const {project, service, store} = reviewProjectService();
  t.after(() => store.close());
  const blocked = new FormalReviewReceipts(root(t)), passing = new FormalReviewReceipts(root(t));
  const base = buildReviewBundle(project, undefined, service);
  blocked.publish(readFixture(base, ["REQ-REVIEW"]), base, () => project, service);
  passing.publish(readFixture(base), base, () => project, service);
  const local = revise(service, project, "REQ-REVIEW", "Save a note and reload it. Show the saved status after reloading.");
  assert(passing.prepare(local, service).bundle.incremental);
  const pending = blocked.prepare(local, service);
  assert.equal(pending.bundle.incremental, undefined);
  assert.equal(pending.receipt, null);
  assert.equal(pending.recovery.needs_formal_review, true);
  const next = revise(service, local, "EXCL-REVIEW", "No external integrations and no public sharing in the first version scope.");
  for (const receipts of [passing, blocked]) {
    const prepared = receipts.prepare(next, service);
    assert.equal(prepared.bundle.incremental, undefined);
    assert.equal(prepared.receipt, null);
    assert.equal(prepared.recovery.needs_formal_review, true);
  }
});
