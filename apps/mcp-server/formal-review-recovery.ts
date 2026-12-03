import { writeFileSync } from "node:fs";
import type { ReviewBundle } from "../../packages/core/spec-review-service.ts";
import { fingerprint } from "../../packages/core/validation.ts";

export type FormalReviewJob = {
  project_id: string; version: number; snapshot_sha256: string; bundle_sha256: string;
  state: string; code?: string; host_sha256?: string; started_ms?: number;
};

export function exactFormalJob(job: FormalReviewJob | null, bundle: ReviewBundle) {
  return job && job.project_id === bundle.project_id && job.version === bundle.product_model_version &&
    job.snapshot_sha256 === bundle.model_sha256 && job.bundle_sha256 === bundle.bundle_sha256 ? job : null;
}

export function automaticRecoveryKey(bundle: ReviewBundle) {
  return fingerprint({project: bundle.project_id, version: bundle.product_model_version,
    snapshot: bundle.model_sha256, material: bundle.material_sha256});
}

export function claimFormalRecovery(path: string, record: {
  previous: FormalReviewJob; project_id: string; version: number; snapshot_sha256: string;
  bundle_sha256: string; host_sha256: string;
}) {
  try {writeFileSync(path, JSON.stringify(record), {flag: "wx", mode: 0o600, flush: true}); return true;}
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return false;
  }
}

/** Call only after exact, authenticated receipt lookup and after checking all matching launch locks. */
export function canRecoverFormalJob(job: FormalReviewJob, next: ReviewBundle, equivalent: ReviewBundle[], host: string) {
  if (job.state !== "UNVERIFIED" || job.code !== "FORMAL_REVIEW_TURN_INCOMPLETE") return false;
  const earlier = [next, ...equivalent].find(bundle => exactFormalJob(job, bundle));
  if (!earlier || earlier.material_sha256 !== next.material_sha256) return false;
  // Older jobs recorded no host hash. For those records only a distinct,
  // known-compatible runner policy is a verifiable change.
  return earlier.policy_sha256 !== next.policy_sha256 || !!job.host_sha256 && job.host_sha256 !== host;
}
