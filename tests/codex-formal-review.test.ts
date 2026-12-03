import assert from "node:assert/strict";
import { mkdtempSync,rmSync,writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { codexFormalPrompt,codexIsolation,formalDisabledFeatures,formalProfile,formalScopeFingerprint } from "../apps/mcp-server/codex-formal-proof.ts";
import { formalReviewBinding,FormalReviewReceipts } from "../apps/mcp-server/formal-review-receipt.ts";
import { runFormalReviewTurn } from "../apps/mcp-server/formal-review-turn.ts";
import { AuditService } from "../packages/core/audit-service.ts";
import { buildReviewBundle } from "../packages/core/spec-review-service.ts";
import { fingerprint } from "../packages/core/validation.ts";
import { reviewProjectService } from "./fixtures/spec-review-project.ts";

test("current formal review asks for native integration evidence and preserves the historical prompt shape", () => {
  const {project, service} = reviewProjectService();
  const bundle = buildReviewBundle(project, undefined, service);
  const current = codexFormalPrompt(bundle, "run", "nonce").prompt;
  const historical = codexFormalPrompt({...bundle,
    policy_sha256: "ac2e375f4df3452a56871b2c952e9f1c2c54efab36e2a409f6a846241ae9a453"}, "run", "nonce").prompt;
  const directive = current.split("\n").find(line => line.startsWith("For integrations,"));
  assert.match(directive ?? "", /Do not require a replacement flow or a new capability/);
  assert.equal(current.replace(directive + "\n", ""), historical);
});

const fakeHost = `
const lines = require("node:readline").createInterface({input: process.stdin});
const f = JSON.parse(require("node:fs").readFileSync("fixture.json", "utf8"));
const send = row => process.stdout.write(JSON.stringify(row) + "\\n");
let inventoryReads = 0;
lines.on("line", raw => {
  const {id, method, params} = JSON.parse(raw);
  const reply = result => send({id, result});
  switch (method) {
    case "initialize": reply({}); break;
    case "experimentalFeature/list": reply({data: f.features.map(name => ({name, enabled: false}))}); break;
    case "config/read":
      reply({config: {permissions: {[f.profile]: {filesystem: {":root": "deny"}, network: {enabled: false}}}, web_search: "disabled"}}); break;
    case "thread/start":
      reply({thread: {id: "thread", path: null, turns: [], cliVersion: "fixture", environments: [], ephemeral: true},
        runtimeWorkspaceRoots: [], instructionSources: [], model: "fixture", modelProvider: "openai", approvalPolicy: "never",
        sandbox: {type: "readOnly", networkAccess: f.scenario === "network"}, activePermissionProfile: {id: f.profile}}); break;
    case "mcpServerStatus/list":
      inventoryReads++;
      reply({data: f.scenario === "post-tools" && inventoryReads === 3 ? [{name: "surprise", tools: {newTool: {}}}] : []}); break;
    case "turn/start":
      reply({turn: {id: "turn"}});
      send({method: "item/completed", params: {threadId: "thread", turnId: "turn",
        item: {type: "userMessage", id: "input", content: f.scenario === "changed-input" ? [{type: "text", text: "changed"}] : params.input}}});
      if (f.scenario === "tool-event") send({method: "item/started", params: {threadId: "thread", turnId: "turn", item: {type: "commandExecution"}}});
      if (f.scenario !== "no-final") send({method: "item/completed", params: {threadId: "thread", turnId: "turn",
        item: {type: "agentMessage", id: "answer", text: JSON.stringify(f.response)}}});
      send({method: "turn/completed", params: {threadId: f.scenario === "wrong-thread" ? "elsewhere" : "thread",
        turn: {id: f.scenario === "wrong-turn" ? "elsewhere" : "turn", status: f.scenario === "failed-status" ? "failed" : "completed",
          ...(f.scenario === "host-error" ? {error: {message: "fixture-only private host text", codexErrorInfo: "other"}} : {})}}});
  }
});
`;

test("host proof observes input, isolation and scope, then the broker signs an authenticated exact receipt", async t => {
  const {project, store, service} = reviewProjectService();
  const root = mkdtempSync(join(tmpdir(), "xmi-formal-codex-proof-"));
  t.after(() => {store.close(); rmSync(root, {recursive: true, force: true});});
  const bundle = buildReviewBundle(project, undefined, service), binding = formalReviewBinding(bundle);
  const {prompt, material} = codexFormalPrompt(bundle, binding.run_id, binding.nonce), scope = formalScopeFingerprint(bundle);
  const response = {schema_version: "XMI-REVIEW-RESPONSE/1", bundle_sha256: bundle.bundle_sha256,
    covered_ids: bundle.required_ids, covered_files: bundle.candidate.files.map(file => file.path),
    scope_requirements: bundle.scope_requirements, findings: [], unresolved_ids: []};
  writeFileSync(join(root, "app-server"), fakeHost);
  const execute = async (scenario: string) => {
    writeFileSync(join(root, "fixture.json"), JSON.stringify({scenario, profile: formalProfile, features: formalDisabledFeatures,
      response: {run_id: binding.run_id, response}}));
    return await runFormalReviewTurn({executable: process.execPath, directory: root, pluginIds: [], signal: AbortSignal.timeout(5000),
      subject: {nonce: binding.nonce, scope_sha256: scope}}, prompt, material.outputSchema);
  };
  const observed = await execute("complete");
  assert("proof" in observed);
  const {text, proof, ...native} = observed;
  const receipt = {schema_version: "XMI-CODEX-HOST-FORMAL-SPEC-REVIEW/1", binding, completed_at: new Date().toISOString(),
    executable_sha256: "a".repeat(64), isolation: {kind: codexIsolation, evidence_sha256: fingerprint(proof), host: proof},
    native: {...native, response_sha256: fingerprint(text)}, response: material.collect(JSON.parse(text), binding.run_id)};
  const broker = new FormalReviewReceipts(join(root, "receipts"));
  for (const field of ["scope_sha256", "input_sha256", "output_schema_sha256", "run_nonce", "observed_response_sha256"]) {
    const altered = {...proof, [field]: "b".repeat(64)};
    assert.throws(() => broker.publish({...receipt, isolation: {...receipt.isolation, host: altered,
      evidence_sha256: fingerprint(altered)}}, bundle, () => project, service), {code: "FORMAL_REVIEW_HOST_PROOF_BINDING"});
  }
  broker.publish(receipt, bundle, () => project, service);
  assert.deepEqual(broker.read(project, service), receipt);
  assert.equal(new AuditService().run(project, {...binding, isolation: codexIsolation,
    findings: [], unresolved_ids: []}).isolation_status, codexIsolation);
  await assert.rejects(execute("network"), {code: "FORMAL_REVIEW_PERMISSION_PROFILE_UNVERIFIED"});
  await assert.rejects(execute("changed-input"), {code: "FORMAL_REVIEW_INPUT_BINDING"});
  await assert.rejects(execute("tool-event"), {code: "FORMAL_REVIEW_UNEXPECTED_TOOL"});
  await assert.rejects(execute("post-tools"), {code: "FORMAL_REVIEW_UNEXPECTED_TOOL"});
  await assert.rejects(execute("wrong-thread"), {code: "FORMAL_REVIEW_SOURCE_MISMATCH"});
  await assert.rejects(execute("wrong-turn"), {code: "FORMAL_REVIEW_SOURCE_MISMATCH"});
  for (const [scenario, reason] of [["failed-status", "STATUS_NOT_COMPLETED"],
    ["host-error", "HOST_TURN_ERROR"], ["no-final", "FINAL_MESSAGE_MISSING"]]) {
    await assert.rejects(execute(scenario!), (error: unknown) => {
      const failure = error as {code: string; diagnostic: {reason: string}};
      assert.equal(failure.code, "FORMAL_REVIEW_TURN_INCOMPLETE");
      assert.equal(failure.diagnostic.reason, reason);
      assert(!JSON.stringify(failure.diagnostic).includes("fixture-only private host text"));
      return true;
    });
  }
});
