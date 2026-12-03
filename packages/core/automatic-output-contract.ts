import { z } from "zod";
import { prototypeDraftSchema } from "./prototype-preview.ts";

export const automaticInterviewSchema = z.strictObject({
  draft: prototypeDraftSchema,
  answers: z.array(z.strictObject({turn_id: z.uuid(), text: z.string().trim().min(1).max(4000)})).min(1).max(32),
});
export const automaticFindingSchema = z.strictObject({id: z.string(), source_version: z.number().int().positive(),
  action: z.enum(["RECHECK_REVISIONS", "RECHECK_EVIDENCE", "REPAIR_SPEC", "VERIFY_RUNTIME", "WAIT_UPSTREAM"]), affected_ids: z.array(z.string())});
export const automaticResultSchema = z.strictObject({project_id: z.string(), model_version: z.number().int().positive(),
  job_id: z.string(), state: z.enum(["WRITTEN", "CANDIDATE_WRITTEN", "BLOCKED", "CHECKING", "UNFINISHED"]),
  user_message: z.string(), reused: z.boolean(), package_directory: z.string().nullable(), file_count: z.number().int().nonnegative(),
  spec_version: z.string().nullable(), readiness: z.string().nullable(), achieved_level: z.string().nullable(),
  review: z.enum(["LOCAL_PASS", "PASS", "BLOCKING", "WAITING", "UNAVAILABLE"]),
  issue_codes: z.array(z.string()), issue_count: z.number().int().nonnegative(), repair_count: z.number().int().nonnegative(),
  findings_to_follow: z.array(automaticFindingSchema).optional()});
