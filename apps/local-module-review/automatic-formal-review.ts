import { spawn } from "node:child_process";
import { existsSync,lstatSync,readFileSync,readdirSync } from "node:fs";
import { dirname,isAbsolute,join } from "node:path";
import { fileURLToPath } from "node:url";
import { assessFeasibility } from "../../packages/core/solution-feasibility.ts";
import { reviewPolicyFingerprint } from "../../packages/core/spec-review-service.ts";
import { fingerprint } from "../../packages/core/validation.ts";
import type { Project } from "../../packages/shared-types/domain.ts";
import { reviewCodexExecutable } from "./codex-formal-executable.ts";
import { codexReviewPaths } from "./host-paths.ts";

const sourceRunner = fileURLToPath(new URL("../../tools/formal-review.mjs", import.meta.url));
const runner = existsSync(sourceRunner) ? sourceRunner : fileURLToPath(new URL("../../../tools/formal-review.mjs", import.meta.url));
const localPath = (path?: string): path is string =>
  !!path && isAbsolute(path) && !/^[\\/]{2}/u.test(path);

export function requiresFormalReview(project: Project): boolean {
  const policy = project.delivery_policy;
  return policy?.effective_mode === "FAST_DEVELOPMENT" || policy?.effective_mode === "PRODUCT_GRADE" ||
    policy?.effective_mode === "FAST_VALIDATION" && policy.risk_overrides.some(row =>
      row.status === "CONFIRMED" && row.resolution === "UPGRADE_SCOPE" && row.minimum_mode !== "FAST_VALIDATION");
}

/** Poll only compact native metadata. Verified readiness still comes from the receipt. */
function reviewJobs(project: Project) {
  const installed = process.env.XMI_FORMAL_REVIEW_INSTALLED_DB;
  if (!installed || !localPath(installed)) return [];
  const jobs = join(dirname(installed), "xmi-formal-review-jobs"), snapshot = fingerprint(project);
  if (!existsSync(jobs)) return [];
  return readdirSync(jobs).sort().flatMap(name => {
    if (!/^[a-f0-9]{64}\.json$/u.test(name)) return [];
    try {
      const path = join(jobs, name), stat = lstatSync(path);
      if (!stat.isFile() || stat.size > 16_384) return [];
      const job = JSON.parse(readFileSync(path, "utf8"));
      return job.project_id === project.project_id && job.version === project.model_version &&
        job.snapshot_sha256 === snapshot ? [{name, state: String(job.state), mtime: stat.mtimeMs}] : [];
    } catch {return [];}
  });
}

export function formalReviewFinished(project: Project) {
  const jobs = reviewJobs(project);
  return !jobs.some(job => job.state === "RUNNING") &&
    jobs.some(job => ["COMPLETED", "UNVERIFIED", "LOCAL_CHECK_BLOCKED"].includes(job.state));
}

export function formalReviewJobRevision(project: Project) {return fingerprint(reviewJobs(project));}

export function formalReviewRuntimeRevision() {
  const configured = process.env.XMI_FORMAL_REVIEW_CODEX;
  if (!localPath(configured)) return "unavailable";
  const path = reviewCodexExecutable(configured) ?? configured;
  try {
    const stat = lstatSync(path);
    return fingerprint({policy: reviewPolicyFingerprint(), path, size: stat.size, modified: stat.mtimeMs});
  } catch {return "unavailable";}
}

/** Activated only by the local plugin's trusted configuration after a genuine finalization. */
export function queueConfirmedFormalReview(project: Project, database: string) {
  if (!requiresFormalReview(project)) return false;
  const approved = project.items.findLast(item => item.status === "CONFIRMED" && item.blueprint_detail);
  if (approved?.blueprint_detail?.feasibility_fingerprint !== assessFeasibility(project).fingerprint) return false;
  if (reviewJobs(project).some(job => job.state === "RUNNING")) return true;
  const installed = process.env.XMI_FORMAL_REVIEW_INSTALLED_DB;
  const configured = process.env.XMI_FORMAL_REVIEW_CODEX;
  if (!localPath(installed) || !localPath(configured) || !localPath(database)) return false;
  const codex = reviewCodexExecutable(configured) ?? configured;
  const config = join(dirname(codexReviewPaths().sessions), "config.toml");
  const args = ["--automatic", "--project-db", database, "--project-id", project.project_id, "--version", String(project.model_version),
    "--installed-db", installed, "--work-dir", join(dirname(installed), "xmi-formal-review-runs"),
    "--codex", codex, "--config", config];
  const child = spawn(process.execPath, [runner, ...args], {stdio: "ignore", windowsHide: true, detached: true});
  child.once("error", () => process.stderr.write("XMI_FORMAL_REVIEW_LAUNCH_FAILED\n"));
  child.unref();
  return true;
}
