import {DatabaseSync} from "node:sqlite";
import {createHash} from "node:crypto";
import {closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync} from "node:fs";
import {dirname, isAbsolute, join} from "node:path";
import {parseArgs} from "node:util";
import {replay} from "../packages/core/project-service.ts";
import {fingerprint} from "../packages/core/validation.ts";
import {requireCondition} from "../packages/core/errors.ts";
import {FormalReviewReceipts} from "../apps/mcp-server/formal-review-receipt.ts";
import {previousFormalBundles} from "../apps/mcp-server/prior-formal-policy.ts";
import {runCodexFormalReview} from "../apps/mcp-server/codex-formal-review.ts";
import {requiresFormalReview} from "../apps/local-module-review/automatic-formal-review.ts";
import {AuditService} from "../packages/core/audit-service.ts";
import {XSpecService} from "../packages/core/xspec-service.ts";
import {automaticRecoveryKey, canRecoverFormalJob, claimFormalRecovery, exactFormalJob} from "../apps/mcp-server/formal-review-recovery.ts";

const {values} = parseArgs({options: {
  ...Object.fromEntries(["project-db", "project-id", "version", "bundle", "installed-db", "work-dir", "codex", "config", "bind-local-inputs", "registered-bundle"]
    .map(name => [name, {type: "string"}])),
  "prepare-only": {type: "boolean"},
  "automatic": {type: "boolean"},
  "status-only": {type: "boolean"},
}});

const output = value => console.log(JSON.stringify(value));
const failureCode = error => error?.code ?? error?.name ?? "FORMAL_REVIEW_ERROR";
const readStatus = path => {
  try {return JSON.parse(readFileSync(path, "utf8"));}
  catch (error) {if (error?.code !== "ENOENT") throw error; return null;}
};

async function main() {
  const version = Number(values.version);
  const automatic = values.automatic, statusOnly = values["status-only"];
  const registeredBundle = values["registered-bundle"];
  requireCondition(registeredBundle === undefined || ((statusOnly || values["prepare-only"]) && !values.bundle &&
    /^[a-f0-9]{64}$/u.test(registeredBundle)), "FORMAL_REVIEW_ARGUMENTS");
  const localPath = path => isAbsolute(path ?? "") && !/^[\\/]{2}/u.test(path);
  requireCondition(Number.isSafeInteger(version) && version > 0 && /^XMI-[A-Z0-9-]+$/u.test(values["project-id"] ?? "") &&
    ["project-db", "installed-db"].every(name => localPath(values[name])) &&
    [values["prepare-only"], automatic, statusOnly, values["bind-local-inputs"]].filter(Boolean).length <= 1 &&
    (values["prepare-only"] || statusOnly || localPath(values["bind-local-inputs"]) ||
      ((automatic && !values.bundle) || /^[a-f0-9]{64}$/u.test(values.bundle ?? "")) &&
      ["work-dir", "codex", "config"].every(name => localPath(values[name]))), "FORMAL_REVIEW_ARGUMENTS");
  const directory = join(dirname(values["installed-db"]), "xmi-formal-reviews");
  const receipts = new FormalReviewReceipts(directory);
  const readSnapshot = () => {
    const db = new DatabaseSync(values["project-db"], {readOnly: true});
    try {
      const row = db.prepare("SELECT body FROM snapshots WHERE project_id=?").get(values["project-id"]);
      requireCondition(row, "FORMAL_REVIEW_PROJECT_NOT_FOUND");
      const events = db.prepare("SELECT body FROM events WHERE project_id=? ORDER BY version").all(values["project-id"])
        .map(event => JSON.parse(event.body));
      const p = replay(events);
      requireCondition(fingerprint(p) === fingerprint(JSON.parse(row.body)), "CORRUPT_SNAPSHOT");
      requireCondition(p.project_id === values["project-id"] && p.model_version === version, "SPEC_REVIEW_STALE");
      return {project: p, events};
    } finally {db.close();}
  };
  const readCurrent = () => readSnapshot().project;
  const history = {history: () => readSnapshot().events};
  const subject = readSnapshot();
  const frozenHistory = {history: () => subject.events};
  requireCondition(!values["bind-local-inputs"] && !registeredBundle,"PRIVATE_PROJECT_EXTENSION_NOT_DISTRIBUTED");
  const selectedRegistration = undefined;
  const {bundle, recovery, receipt, coverage, historical_receipt, localInputs, localInputsRequired, base_bundle_sha256} =
    receipts.prepare(subject.project, frozenHistory, undefined, selectedRegistration);
  const binding = {version, project_id: bundle.project_id, bundle_sha256: bundle.bundle_sha256, snapshot_sha256: bundle.model_sha256};
  if (values["prepare-only"]) {
    const requiresNuRegistration = false;
    return output({state: requiresNuRegistration ? "LOCAL_INPUTS_REQUIRED" : "PREPARED",
      ...binding, base_bundle_sha256, material_bytes: bundle.material_bytes, material_sha256: bundle.material_sha256,
      ...recovery, historical_receipt, review_coverage: coverage,
      review_scope: coverage?.kind === "REUSED" ? {kind: "REUSED", baseline: coverage.baseline}
        : bundle.incremental ? {kind: "INCREMENTAL", ...bundle.incremental, item_ids: bundle.required_ids} : {kind: "FULL"},
      local_inputs_required: localInputsRequired, local_input_paths: bundle.local_input_paths ?? []});
  }
  if (!statusOnly && !receipt) {
    requireCondition(!localInputsRequired || localInputs, "FORMAL_REVIEW_LOCAL_INPUTS_REQUIRED");
    requireCondition(!localInputs || values.bundle, "FORMAL_REVIEW_LOCAL_BUNDLE_REQUIRED");
  }
  if (values.bundle) requireCondition(bundle.bundle_sha256 === values.bundle, "FORMAL_REVIEW_EXPECTED_BUNDLE");
  const completed = (record, reused, elapsedMs = 0, proof = coverage) => ({state: "COMPLETED", ...binding, reused,
    run_id: record.binding.run_id, findings: record.response.findings.length,
    blocking: record.response.findings.filter(f => f.severity === "BLOCKING").length,
    unresolved: record.response.unresolved_ids.length, elapsed_ms: elapsedMs, model: record.native.model,
    review_coverage: proof, reviewed_model_version: record.binding.model_version,
    isolation: record.isolation.kind, isolation_evidence_sha256: record.isolation.evidence_sha256});
  if (receipt) {
    requireCondition(fingerprint(readCurrent()) === bundle.model_sha256, "SPEC_REVIEW_STALE");
    return output(completed(receipt, true));
  }
  const jobs = join(dirname(directory), "xmi-formal-review-jobs");
  const snapshotLock = join(jobs, "snapshot-" + binding.snapshot_sha256 + ".lock");
  const prefix = join(jobs, bundle.bundle_sha256), lock = prefix + ".lock", statePath = prefix + ".json";
  const prior = !registeredBundle && (automatic || statusOnly) ? previousFormalBundles(bundle) : [];
  const status = () => {
    const states = [bundle, ...prior].map(candidate =>
      exactFormalJob(readStatus(join(jobs, candidate.bundle_sha256 + ".json")), candidate)).filter(Boolean);
    return states.find(job => job.state === "RUNNING") ?? states[0] ?? null;
  };
  const previous = status();
  if (statusOnly) {
    const state = previous?.state === "RUNNING" && Date.now() - previous.started_ms > 960_000
      ? {...previous, state: "UNVERIFIED", code: "FORMAL_REVIEW_DEADLINE"} : previous;
    return output(state ?? {state: !registeredBundle && existsSync(snapshotLock) ? "RUNNING" : "NOT_STARTED", ...binding});
  }
  if (automatic && !requiresFormalReview(subject.project)) {
    return output({state: "NOT_APPLICABLE", ...binding});
  }
  const hostHash = automatic ? createHash("sha256").update(readFileSync(values.codex)).digest("hex") : undefined;
  const recoveryPath = join(jobs, "recovery-" + automaticRecoveryKey(bundle) + ".json");
  const eligible = job => !existsSync(recoveryPath) && (!job || canRecoverFormalJob(job, bundle, prior, hostHash));
  if (automatic && (!eligible(previous) || prior.some(candidate => existsSync(join(jobs, candidate.bundle_sha256 + ".lock")))))
    return output(previous ?? {state: "RUNNING", ...binding});
  mkdirSync(jobs, {recursive: true});
  let lockedSnapshot = false;
  try {
    closeSync(openSync(snapshotLock, "wx", 0o600));
    lockedSnapshot = true;
    closeSync(openSync(lock, "wx", 0o600));
  }
  catch (error) {
    if (lockedSnapshot) unlinkSync(snapshotLock);
    if (error?.code !== "EEXIST") throw error;
    return output({state: "RUNNING", ...binding});
  }
  const save = result => {
    const temporary = statePath + ".tmp";
    writeFileSync(temporary, JSON.stringify(result), {mode: 0o600});
    renameSync(temporary, statePath);
  };
  try {
    const cached = receipts.read(readCurrent(), history, selectedRegistration);
    if (cached) return output(completed(cached, true));
    const claimed = status();
    if (automatic && (!eligible(claimed) || prior.some(candidate => existsSync(join(jobs, candidate.bundle_sha256 + ".lock")))))
      return output(claimed ?? {state: "RUNNING", ...binding});
    if (automatic) {
      const xspec = new XSpecService(undefined, {history: () => subject.events});
      const validation = xspec.validate(subject.project, xspec.compile(subject.project));
      if (new AuditService().run(subject.project).deterministic_status === "BLOCKING" ||
        !validation.package_valid || validation.readiness_evaluation.hard_gates.some(gate => gate.gate === 11 && gate.status === "FAIL")) {
        const blocked = {state: "LOCAL_CHECK_BLOCKED", ...binding};
        save(blocked);
        return output(blocked);
      }
    }
    const config = readFileSync(values.config, "utf8");
    const pluginIds = [...config.matchAll(/^\[plugins\."([^"\r\n]+)"\]/gmu)].map(match => match[1]);
    const cancellation = new AbortController();
    for (const name of ["SIGINT", "SIGTERM"]) process.once(name, () => cancellation.abort());
    if (automatic && claimed && !claimFormalRecovery(recoveryPath, {...binding, previous: claimed, host_sha256: hostHash}))
      return output(claimed);
    const started = Date.now();
    save({state: "RUNNING", ...binding, started_ms: started, host_sha256: hostHash});
    output({state: "STARTED", ...binding, material_bytes: bundle.material_bytes});
    const {receipt, reused} = await runCodexFormalReview(readCurrent, {directory: values["work-dir"],
      codexExecutable: values.codex, pluginIds, signal: cancellation.signal, receipts, history, bundle});
    const current = receipts.prepare(readCurrent(), history);
    requireCondition(current.receipt?.binding.run_id === receipt.binding.run_id, "FORMAL_REVIEW_RECEIPT_READBACK");
    const result = completed(receipt, reused, Date.now() - started, current.coverage);
    save(result);
    output(result);
  } catch (error) {
    save({state: "UNVERIFIED", ...binding, code: failureCode(error), host_sha256: hostHash, diagnostic: error?.diagnostic});
    throw error;
  } finally {
    try {unlinkSync(lock);}
    finally {unlinkSync(snapshotLock);}
  }
}

try {
  await main();
} catch (error) {
  console.error(JSON.stringify({state: "UNVERIFIED", code: failureCode(error), diagnostic: error?.diagnostic}));
  process.exitCode = 1;
}
