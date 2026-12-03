import { createHash } from "node:crypto";
import { lstatSync,mkdirSync,mkdtempSync,readFileSync,rmdirSync,statSync } from "node:fs";
import { join } from "node:path";
import { requireCondition } from "../../packages/core/errors.ts";
import type { ReviewBundle,ReviewHistorySource } from "../../packages/core/spec-review-service.ts";
import { reviewPolicyFingerprint } from "../../packages/core/spec-review-service.ts";
import { fingerprint } from "../../packages/core/validation.ts";
import type { Project } from "../../packages/shared-types/domain.ts";
import { codexFormalPrompt,codexIsolation,formalScopeFingerprint } from "./codex-formal-proof.ts";
import type { FormalReviewReceipts } from "./formal-review-receipt.ts";
import { formalReviewBinding } from "./formal-review-receipt.ts";
import { runFormalReviewTurn } from "./formal-review-turn.ts";

type Options = {directory: string; codexExecutable: string; pluginIds: string[]; signal: AbortSignal;
  receipts: FormalReviewReceipts; history: ReviewHistorySource; bundle: ReviewBundle};

export async function runCodexFormalReview(readCurrent: () => Project, options: Options) {
  options.signal.throwIfAborted();
  const bundle = options.receipts.verifyBundle(options.bundle, readCurrent(), options.history);
  requireCondition(bundle.policy_sha256 === reviewPolicyFingerprint(), "FORMAL_REVIEW_POLICY_CHANGED");
  const binding = formalReviewBinding(bundle);
  const {prompt, material} = codexFormalPrompt(bundle, binding.run_id, binding.nonce);
  requireCondition(statSync(options.codexExecutable).isFile(), "FORMAL_REVIEW_CODEX_EXECUTABLE_MISSING");
  const executableDigest = () => createHash("sha256").update(readFileSync(options.codexExecutable)).digest("hex");
  const executable_sha256 = executableDigest();
  mkdirSync(options.directory, {recursive: true});
  requireCondition(lstatSync(options.directory).isDirectory() && !lstatSync(options.directory).isSymbolicLink(),
    "FORMAL_REVIEW_WORK_DIRECTORY");
  // Only the local broker sees the reviewed project. The Codex thread receives
  // the frozen input by stdio, with no project environment or file-based prompt.
  const directory = mkdtempSync(join(options.directory, "codex-review-"));
  try {
    const observed = await runFormalReviewTurn({executable: options.codexExecutable, directory,
      pluginIds: options.pluginIds, signal: options.signal, timeoutMs: bundle.material_bytes > 128 * 1024 ? 900_000 : 360_000,
      subject: {nonce: binding.nonce, scope_sha256: formalScopeFingerprint(bundle)}}, prompt, material.outputSchema);
    requireCondition("proof" in observed && executableDigest() === executable_sha256, "FORMAL_REVIEW_HOST_PROOF_BINDING");
    const {text, proof, ...native} = observed;
    const response = material.collect(JSON.parse(text), binding.run_id);
    options.signal.throwIfAborted();
    const receipt = options.receipts.publish({schema_version: "XMI-CODEX-HOST-FORMAL-SPEC-REVIEW/1", binding,
      completed_at: new Date().toISOString(), executable_sha256,
      isolation: {kind: codexIsolation, evidence_sha256: fingerprint(proof), host: proof},
      native: {...native, response_sha256: fingerprint(text)}, response}, bundle, readCurrent, options.history);
    return {receipt, reused: false};
  } finally {
    // Remove only the empty directory allocated by this call.
    try {rmdirSync(directory);} catch { /* A host diagnostic must remain available for inspection. */ }
  }
}
