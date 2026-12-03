import {preservesApprovedBoundary} from "../packages/core/blueprint-evidence.ts";
import {commandSchema} from "../packages/shared-types/domain.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import {createXmiServer} from "../apps/mcp-server/server.ts";
import {buildReviewBundle, validateReviewBundle} from "../packages/core/spec-review-service.ts";
import {reviewProjectService} from "./fixtures/spec-review-project.ts";

test("public distribution exposes generic design tools without a private historical repair entry",async t=>{
  const seed=reviewProjectService(), server=createXmiServer(seed.service);
  const client=new Client({name:"public-distribution-check",version:"1"});
  const [a,b]=InMemoryTransport.createLinkedPair();await server.connect(a);await client.connect(b);
  t.after(async()=>{await client.close();await server.close();seed.store.close();});
  const tools=(await client.listTools()).tools.map(tool=>tool.name);
  assert.ok(tools.includes("xmi_project_get"));
  assert.equal(tools.includes("xmi_historical_confirmation_recover"),false);
});

test("public review retains every active canonical item and refuses private supplemental inputs",()=>{
  const seed=reviewProjectService();
  try {
    const history={history:()=>seed.service.history(seed.project.project_id)};
    const bundle=buildReviewBundle(seed.project,undefined,history);
    assert.deepEqual(bundle.required_ids,seed.project.items.filter(item=>!["REJECTED","SUPERSEDED"].includes(item.status)).map(item=>item.id).sort());
    assert.deepEqual(validateReviewBundle(bundle,seed.project,history),bundle);
    assert.equal(bundle.local_input_paths,undefined);
    assert.throws(()=>buildReviewBundle(seed.project,undefined,history,"CURRENT",{files:[]}),/PRIVATE_PROJECT_EXTENSION_NOT_DISTRIBUTED/);
    assert.throws(()=>validateReviewBundle({...bundle,local_input_paths:["private-addon/secret.md"]},seed.project,history));
  } finally {seed.store.close();}
});

test("private repair commands are absent from the public domain schema",()=>{
 const kinds=commandSchema.options.flatMap((option): string[]=>{const kind=option.shape.kind;return "value" in kind?[kind.value]:kind.options;});
 assert.equal(kinds.includes("SCHEDULE_EVIDENCE_ATTACHED"),false);
 assert.equal(kinds.includes("CONFIRMED_RUNTIME_RULES_ALIGNED"),false);
 assert.equal(kinds.includes("CONFIRMED_BACKEND_REFERENCES_ALIGNED"),false);
});

test("generic blueprint evidence accepts only an exact existing confirmed typed fact",()=>{
 const seed=reviewProjectService();try{const prior=seed.project.items.find(item=>item.status==="CONFIRMED")!;
 assert.equal(preservesApprovedBoundary(prior,[prior]),true);
 assert.equal(preservesApprovedBoundary({...prior,statement:prior.statement+" SYNTHETIC NEW BEHAVIOR"},[prior]),false);
 assert.equal(preservesApprovedBoundary(prior,[{...prior,status:"PROPOSED"}]),false);
 }finally{seed.store.close();}
});
