import assert from "node:assert/strict";
import type {Project} from "../../packages/shared-types/domain.ts";

/** A derived blueprint binding may change; previously confirmed product text and choices may not. */
export function assertUnchangedItems(before: Project, after: Project, changed: string[]) {
  const rest=(project: Project)=>project.items.filter(item=>!changed.includes(item.id));
  assert.deepEqual(rest(after).map(item=>item.id),rest(before).map(item=>item.id));
  for(const original of rest(before)) {
    const current=after.items.find(item=>item.id===original.id)!;
    if(original.type!=="solution_blueprint") {assert.deepEqual(current,original);continue;}
    const expected=structuredClone(original);
    expected.version=current.version;expected.updated_at=current.updated_at;expected.links=current.links;
    assert.deepEqual(current.source_refs.slice(0,original.source_refs.length),original.source_refs);
    const derived=current.source_refs.slice(original.source_refs.length);
    assert.ok(derived.length<=1);
    for(const source of derived){assert.equal(source.type,"system_rule");assert.match(source.ref,/^xmi:confirmed-blueprint-binding:[a-f0-9]{64}$/);}
    expected.source_refs=current.source_refs;
    if(expected.blueprint_detail&&current.blueprint_detail) {
      expected.blueprint_detail.feasibility_inputs=current.blueprint_detail.feasibility_inputs;
      expected.blueprint_detail.feasibility_fingerprint=current.blueprint_detail.feasibility_fingerprint;
    }
    assert.deepEqual(current,expected);
  }
}
