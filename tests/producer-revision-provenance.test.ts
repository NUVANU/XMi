import assert from "node:assert/strict";
import test from "node:test";
import { fingerprint,itemFingerprint } from "../packages/core/validation.ts";
import { XSpecService } from "../packages/core/xspec-service.ts";
import type { DomainEvent } from "../packages/shared-types/domain.ts";
import { reviewProjectService,reviewSource } from "./fixtures/spec-review-project.ts";

const manifest = (artifact: ReturnType<XSpecService["compile"]>) =>
  JSON.parse(artifact.files.find(file => file.path === "manifest.json")!.content).producer_evidence;

test("the current owner revision supplies provenance after later non-text changes", t => {
  const {service, project, store} = reviewProjectService();
  t.after(() => store.close());
  const item = project.items.find(row => row.id === "REQ-REVIEW")!;
  const source_ref = {type: "owner_action" as const, ref: "test:current-revised-source"};
  const revised = service.execute({project_id: project.project_id, expected_version: project.model_version,
    idempotency_key: "revise", command: {kind: "ITEM_TEXT_REVISED", item_id: item.id, fingerprint: itemFingerprint(item),
      statement: item.statement + " Only one record is stored per run.",
      owner_action: {intent: "REVISE_TEXT", source_ref}}}, "owner");
  const revision = service.history(project.project_id).at(-1)!;
  const next = service.execute({project_id: revised.project_id, expected_version: revised.model_version,
    idempotency_key: "unrelated-draft", command: {kind: "CANDIDATE_EXTRACTED",
      candidate: {id: "UNRELATED-DRAFT", type: "constraint", statement: "A later draft.", status: "PROPOSED",
        source_refs: [reviewSource]}}}, "agent");
  const history = service.history(project.project_id), build = (events: DomainEvent[]) =>
    new XSpecService(undefined, {history: () => events}).compile(next);
  const evidence = manifest(build(history));
  const row = evidence.item_confirmations.find((entry: {item_id: string}) => entry.item_id === item.id);
  assert.equal(row.item_version, item.version + 1);
  assert.equal(row.event.command_kind, "ITEM_TEXT_REVISED");
  assert.equal(row.event.event_version, revision.version);
  assert.equal(row.event.event_hash, revision.hash);
  assert.deepEqual(row.event.owner_source_ref, source_ref);
  const prior = new XSpecService(undefined, service, "PRE_REVISION_PROVENANCE").compile(next);
  assert.notEqual(manifest(prior).item_confirmations.find((entry: {item_id: string}) => entry.item_id === item.id).event.event_id, revision.event_id);

  function changed(change: (event: DomainEvent) => void) {
    const copy = structuredClone(history), index = revision.version - 1;
    change(copy[index]!);
    for (let pos = index; pos < copy.length; pos++) {
      const {hash, ...event} = copy[pos]!;
      assert.match(hash, /^[a-f0-9]{64}$/u);
      event.previous_hash = copy[pos - 1]!.hash;
      copy[pos] = {...event, hash: fingerprint(event)};
    }
    return copy;
  }
  const revisionCommand = (event: DomainEvent) => {
    assert.equal(event.command.kind, "ITEM_TEXT_REVISED");
    return event.command;
  };
  assert.throws(() => build(changed(event => {event.project_id = "XMI-OTHER";})), {code: "CROSS_PROJECT_EVENT"});
  assert.throws(() => build(history.slice(0, -1)), {code: "PRODUCER_HISTORY_VERSION_MISMATCH"});
  assert.throws(() => build(changed(event => {revisionCommand(event).owner_action.source_ref.ref = "test:other-document";})),
    {code: "PRODUCER_HISTORY_VERSION_MISMATCH"});
  assert.throws(() => build(changed(event => {revisionCommand(event).fingerprint = "a".repeat(64);})), {code: "FINGERPRINT_MISMATCH"});
  assert.throws(() => build(changed(event => {event.actor = "agent";})), {code: "OWNER_ACTION_REQUIRED"});
  assert.throws(() => build(changed(event => {revisionCommand(event).statement += " Different effective text.";})),
    {code: "PRODUCER_HISTORY_VERSION_MISMATCH"});
});
