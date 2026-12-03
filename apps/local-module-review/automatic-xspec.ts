import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { z } from "zod";
import type { AuditResult } from "../../packages/core/audit-service.ts";
import type { automaticInterviewSchema } from "../../packages/core/automatic-output-contract.ts";
import { automaticFindingSchema, automaticResultSchema } from "../../packages/core/automatic-output-contract.ts";
import type { M8AuditEvidence } from "../../packages/core/completeness-service.ts";
import { DomainError, requireCondition } from "../../packages/core/errors.ts";
import type { ClosingLinkRepair, ProjectService } from "../../packages/core/project-service.ts";
import { prototypePreview } from "../../packages/core/prototype-preview.ts";
import { fingerprint } from "../../packages/core/validation.ts";
import { XSpecService } from "../../packages/core/xspec-service.ts";
import type { Project, SourceRef } from "../../packages/shared-types/domain.ts";
import { projectPath } from "../../packages/storage/project-files.ts";
import { DreamKidsDocumentSession } from "../dreamkids-prototype/document-session.ts";
import { publishPrototypeExport } from "../dreamkids-prototype/prototype-export.ts";
import { nativeInterruption, readPending, withReviewLock, writeRecord } from "./adapter.ts";
import { rememberAutomaticCloseout, rememberFormalReviewDispatch } from "./automatic-closeout-continuation.ts";
import { requiresFormalReview } from "./automatic-formal-review.ts";
import type { AutomaticOutputAuthority } from "./automatic-output-authority.ts";
import { readAutomaticAuthority } from "./automatic-output-authority.ts";
import type { AutomaticFinding } from "./automatic-review-work.ts";
import { currentReviewWork } from "./automatic-review-work.ts";
import { readPrototypeReview } from "./prototype.ts";
import { readSingle } from "./single.ts";
type Result = z.infer<typeof automaticResultSchema>;
const jobSchema = z.strictObject({ request: z.string(), model_version: z.number().int(), model_hash: z.string(), prepared: z.boolean(),
    previous_blocks: z.array(z.string()),
    review_repairs: z.array(z.strictObject({ finding: z.string(), repairs: z.array(z.strictObject({ id: z.string(), wording: z.string() })) })),
    review_started: z.number().int().optional(), review_runtime: z.string().optional(), repair_count: z.number().int().nonnegative(),
    backend_aligned: z.boolean().optional(),
    findings_to_follow: z.array(automaticFindingSchema).optional(), review_revision: z.string().optional(),
    result: automaticResultSchema.optional(), files: z.array(z.tuple([z.string(), z.string()])).optional() });
type Job = z.infer<typeof jobSchema>;
type Interview = z.infer<typeof automaticInterviewSchema>;
type Input = {
    project_id: string;
    expected_version: number;
    session_id: string;
    interview?: Interview;
    acceptance_trace?: ClosingLinkRepair[];
};
function interviewSources(input: Interview, authority: AutomaticOutputAuthority): SourceRef[] {
    const sources = new Map(authority.answers.map(row => [row.turn, row.digest]));
    const used = new Set<string>();
    const answers = input.answers.map(({ turn_id, text }) => {
        const digest = fingerprint(text.replace(/\r\n/gu, "\n"));
        requireCondition(!used.has(turn_id) && sources.get(turn_id) === digest, "AUTOMATIC_INTERVIEW_SOURCE_REQUIRED");
        used.add(turn_id);
        return { turn_id, digest, text };
    });
    requireCondition(used.size === authority.answers.length, "AUTOMATIC_INTERVIEW_SOURCE_REQUIRED");
    // Preserve whole interview statements. An excerpt from a negative or
    // qualified answer is not proof that the Owner chose its positive substring.
    const lines = new Set(answers.flatMap(({ text }) => [text, ...text.split(/\r?\n/u)].map(value => value.trim())));
    const draft = input.draft;
    const material = [draft.goal, ...draft.first_version.flatMap(row => [row.show, row.check]),
        ...draft.flow.steps.map(step => step.label),
        ...draft.flow.edges.flatMap(edge => edge.label && !["是", "否", "Yes", "No"].includes(edge.label) ? [edge.label] : []),
        ...(draft.presentation ? [draft.presentation] : [])];
    requireCondition(material.every(statement => lines.has(statement)), "AUTOMATIC_INTERVIEW_SOURCE_REQUIRED");
    return answers.map(({ turn_id, digest }) => ({ type: "conversation_turn", ref: "codex-user-prompt:" + authority.session + ":" + turn_id + ":" + digest }));
}
function readback(root: string, job: Job) {
    if (!job.result?.package_directory)
        return;
    const directory = job.result.package_directory;
    requireCondition(directory.startsWith(projectPath(root, "docs", "xspec") + (process.platform === "win32" ? "\\" : "/")) &&
        lstatSync(directory).isDirectory() && !lstatSync(directory).isSymbolicLink() && job.files, "XSPEC_EXPORT_PACKAGE_MISMATCH");
    requireCondition(readdirSync(directory).length === job.files.length, "XSPEC_EXPORT_PACKAGE_MISMATCH");
    for (const [name, digest] of job.files) {
        const file = projectPath(directory, name);
        requireCondition(lstatSync(file).isFile() && createHash("sha256").update(readFileSync(file)).digest("hex") === digest, "XSPEC_EXPORT_PACKAGE_MISMATCH");
    }
}
export function createAutomaticXSpecRouter(directory: string, root: string, hostSession?: string) {
    const authorityFor = (projectId: string, session: string) => {
        if (hostSession && hostSession !== session)
            return;
        const authority = readAutomaticAuthority(directory, session);
        return authority?.allowed && authority.root === root && authority.project === projectId ? authority : undefined;
    };
    return {
        isEnabled(project: Project, session: string) {
            return !!authorityFor(project.project_id, session);
        },
        isLocalOnly(project: Project, selected?: string) {
            const session = hostSession ?? selected;
            const authority = session ? readAutomaticAuthority(directory, session) : undefined;
            return !!authority?.allowed && authority.root === root && authority.project === project.project_id && !authority.formal;
        },
        permitsFormal(project: Project) {
            const authority = hostSession ? readAutomaticAuthority(directory, hostSession) : undefined;
            return !!authority?.allowed && authority.root === root && authority.project === project.project_id && authority.formal;
        },
        run(service: ProjectService, input: Input, options: {
            audit: (project: Project) => AuditResult;
            auditEvidence: (report: AuditResult) => M8AuditEvidence;
            hasFormal: (project: Project) => boolean;
            currentWork?: (audit: AuditResult) => AutomaticFinding[];
            priorWork?: (project: Project) => AutomaticFinding[];
            reviewRevision?: (project: Project) => string;
            reviewRuntime?: () => string;
            formalFinished?: (project: Project) => boolean;
            queue: (project: Project) => boolean | void;
            cancelled: () => boolean;
        }): Result {
            return withReviewLock(directory, input.session_id, () => {
                const authority = authorityFor(input.project_id, input.session_id);
                requireCondition(authority, "AUTOMATIC_OUTPUT_AUTHORIZATION_REQUIRED");
                const epoch = nativeInterruption(directory, input.session_id);
                requireCondition(![readPending(directory, input.session_id), readSingle(directory, input.session_id),
                    readPrototypeReview(directory, input.session_id)].some(row => row?.status === "PENDING" || row?.status === "GRANTED"), "CHAT_REVIEW_BUSY");
                const current = () => service.get(input.project_id);
                let project = current();
                let initialAudit: AuditResult | undefined;
                requireCondition(!input.interview || !input.acceptance_trace?.length, "AUTOMATIC_INTERVIEW_SOURCE_REQUIRED");
                const request = fingerprint({ base: input.expected_version, interview: input.interview ?? null,
                    ...(input.acceptance_trace?.length ? { acceptance_trace: input.acceptance_trace } : {}) });
                const jobId = fingerprint({ project: input.project_id, session: input.session_id, grant: authority.grant, request });
                const folder = projectPath(root, ".xmi", "automatic-xspec"), path = projectPath(root, ".xmi", "automatic-xspec", jobId + ".json");
                let job = existsSync(path) ? jobSchema.parse(JSON.parse(readFileSync(path, "utf8"))) : undefined;
                const runtimeRevision = options.reviewRuntime?.();
                const reviewRevision = () => {
                    const receipt = options.reviewRevision?.(project) ?? String(options.hasFormal(project));
                    return runtimeRevision ? fingerprint({ receipt, runtime: runtimeRevision }) : receipt;
                };
                const ensureCurrent = (expected: Project) => {
                    requireCondition(!options.cancelled() && nativeInterruption(directory, input.session_id) === epoch, "REQUEST_CANCELLED");
                    requireCondition(fingerprint(current()) === fingerprint(expected), "SPEC_REVIEW_STALE");
                };
                if (job) {
                    requireCondition(job.request === request, "IDEMPOTENCY_KEY_REUSED");
                    if (job.prepared)
                        requireCondition(job.model_version === project.model_version && job.model_hash === fingerprint(project), "SPEC_REVIEW_STALE");
                    if (job.result) {
                        readback(root, job);
                        if (job.result.state !== "CANDIDATE_WRITTEN" &&
                            (job.result.state !== "BLOCKED" || job.review_revision === reviewRevision()))
                            return { ...job.result, reused: true };
                    }
                }
                else {
                    requireCondition(project.model_version === input.expected_version, "SPEC_REVIEW_STALE");
                    ensureCurrent(project);
                    // Keep still-open findings from the reviewed base across the batch.
                    // Repairing one rule must not schedule a new full review while
                    // unrelated evidence gaps or unhandled choices are already known.
                    initialAudit = !input.interview && options.hasFormal(project) ? options.audit(project) : undefined;
                    const previous_blocks = initialAudit?.findings.filter(finding => finding.severity === "BLOCKING").map(finding => finding.id) ?? [];
                    job = { request, model_version: project.model_version, model_hash: fingerprint(project), repair_count: 0,
                        prepared: false, previous_blocks, review_repairs: [] };
                    writeRecord(folder, jobId, job);
                }
                if (!job.prepared || false) {
                    ensureCurrent(project);
                    const reconciled = !input.interview && project.delivery_policy ? service.reconcileForClosing(project.project_id, input.expected_version, "automatic-xspec:" + jobId + (""), input.acceptance_trace ?? [], true) : { project, repairs: [] as string[] };
                    if (input.interview)
                        requireCondition(job.model_hash === fingerprint(project), "SPEC_REVIEW_STALE");
                    project = reconciled.project;
                    ensureCurrent(project);
                    const cleared = new Set(job.review_repairs.filter(row => row.repairs.every(repair => project.items.some(item => item.id === repair.id && fingerprint(item.statement) === repair.wording))).map(row => row.finding));
                    const backend_aligned = false;
                    job = { ...job, prepared: true, model_version: project.model_version, model_hash: fingerprint(project), repair_count: reconciled.repairs.length,
                        ...(backend_aligned ? { backend_aligned, result: undefined, review_started: undefined } : {}),
                        previous_blocks: job.previous_blocks.filter(finding => !cleared.has(finding)) };
                    writeRecord(folder, jobId, job);
                }
                const base: Result = { project_id: project.project_id, model_version: project.model_version, job_id: jobId,
                    state: "UNFINISHED", user_message: "开发文档还缺可核验的资料，已保留当前进度。", reused: false, package_directory: null,
                    file_count: 0, spec_version: null, readiness: null, achieved_level: null, review: "UNAVAILABLE",
                    issue_codes: [], issue_count: 0, repair_count: job.repair_count };
                const priorCandidate = job.result?.state === "CANDIDATE_WRITTEN" || job.result?.state === "BLOCKED" ? job.result : undefined;
                // Cache only against evidence observed before validation. A concurrent
                // receipt that arrives during validation has to reopen a blocked job.
                const observedReviewRevision = reviewRevision();
                const finish = (result: Result, files?: [
                    string,
                    string
                ][]) => {
                    writeRecord(folder, jobId, { ...job, result, files: files ?? (result.package_directory ? job?.files : undefined),
                        review_revision: observedReviewRevision });
                    return result;
                };
                const exportRoot = () => projectPath(root, "docs", "xspec");
                try {
                    if (input.interview) {
                        const sources = interviewSources(input.interview, authority);
                        const preview = prototypePreview(project, input.interview.draft);
                        if (!preview.export_enabled)
                            return finish({ ...base, issue_codes: ["INTERVIEW_INCOMPLETE_OR_SCOPE_UNSUPPORTED"],
                                issue_count: preview.questions.length + preview.blockers.length });
                        const ownerSourceRef = "codex-user-prompt:" + authority.session + ":" + authority.grant.turn + ":" +
                            authority.grant.digest + ":automatic-xspec:" + fingerprint(sources);
                        const session = new DreamKidsDocumentSession(project.project_id, () => { ensureCurrent(project); return project; }, { outputDirectory: exportRoot(), clock: () => authority.at, ownerSourceRef, interviewSources: sources });
                        session.show(preview);
                        const { artifact, package_directory } = session.deliverAuthorizedInterview(preview.snapshot_id);
                        return finish({ ...base, state: "WRITTEN", user_message: "开发文档已生成，可以交给 XDev。", package_directory,
                            file_count: artifact.files.length, spec_version: artifact.spec_version, readiness: "READY_FOR_XDEV",
                            achieved_level: "PROTOTYPE_READY", review: "LOCAL_PASS" }, artifact.files.map(file => [file.path, file.sha256]));
                    }
                    const waiting: Result = { ...base, state: "CHECKING", review: "WAITING", user_message: "正在审查开发文档。" };
                    if (job.review_started && runtimeRevision && runtimeRevision !== "unavailable" &&
                        job.review_runtime !== runtimeRevision && options.formalFinished?.(project))
                        job = { ...job, review_started: undefined };
                    if (job.review_started && Date.now() - job.review_started < 16 * 60000 &&
                        !options.hasFormal(project) && !options.formalFinished?.(project))
                        return waiting;
                    const audit = initialAudit?.state_fingerprint_before === fingerprint(project) ? initialAudit : options.audit(project);
                    const historical = audit.formal_receipt ? [] : job.findings_to_follow ?? options.priorWork?.(project) ?? [];
                    const findings = audit.formal_receipt ? (options.currentWork ?? currentReviewWork)(audit) : historical;
                    job = { ...job, findings_to_follow: historical };
                    const xspec = new XSpecService(root, service);
                    const { artifact, validation } = xspec.finalizeForExport(project, { audit: options.auditEvidence(audit) });
                    const blockingBeforeReview = historical.filter(finding => !finding.action.startsWith("RECHECK_"));
                    // The confirmed migration changes the review subject. Carry prior findings
                    // forward for review, without treating those findings as proof or clearing any gate.
                    if (!job.review_started && (job.backend_aligned || job.previous_blocks.length === 0 && blockingBeforeReview.length === 0) &&
                        authority.formal && requiresFormalReview(project) &&
                        validation.package_valid &&
                        !validation.readiness_evaluation.hard_gates.some(gate => gate.gate === 11 && gate.status === "FAIL") &&
                        audit.deterministic_status === "PASS" && !audit.formal_receipt) {
                        ensureCurrent(project);
                        // Claim the review before dispatch. The existing runner also
                        // deduplicates by its exact frozen review subject.
                        job = { ...job, review_started: Date.now(), review_runtime: runtimeRevision };
                        writeRecord(folder, jobId, job);
                        if (options.queue(project)) {
                            if (job.backend_aligned || job.repair_count > 0) {
                                try {
                                    rememberFormalReviewDispatch(directory, authority, project, jobId, epoch);
                                }
                                catch { /* The durable formal job can still be observed with the identical request. */ }
                            }
                            return waiting;
                        }
                    }
                    const ready = validation.readiness_evaluation.hard_gate_ready;
                    const issueCodes = [...validation.readiness_evaluation.hard_gates, ...validation.readiness_evaluation.mode_gates]
                        .filter(gate => gate.status === "FAIL").map(gate => "GATE_" + gate.gate);
                    const issues = audit.findings.filter(finding => finding.severity === "BLOCKING");
                    const pending = [...new Set([...issueCodes, ...issues.map(finding => finding.id),
                            ...findings.map(finding => finding.id), ...(audit.formal_receipt ? [] : job.previous_blocks),
                            ...(job.review_started && !audit.formal_receipt ? ["FORMAL_REVIEW_ATTEMPT_UNVERIFIED"] : []),
                            ...(!audit.formal_receipt && requiresFormalReview(project) && !authority.formal ? ["FORMAL_REVIEW_AUTHORIZATION_REQUIRED"] : [])])];
                    const review = audit.independent_review_status === "PASS" ? "PASS"
                        : audit.independent_review_status === "BLOCKING" || audit.deterministic_status === "BLOCKING" ? "BLOCKING"
                            : requiresFormalReview(project) ? "UNAVAILABLE" : "LOCAL_PASS";
                    ensureCurrent(project);
                    if (!ready) {
                        const engineering = findings.some(finding => finding.action === "VERIFY_RUNTIME" || finding.action === "WAIT_UPSTREAM");
                        const message = engineering ? "正式交付仍待核验运行或接口证据。已定设计继续沿用。"
                            : !authority.formal && requiresFormalReview(project) && !audit.formal_receipt ? "正式收尾未完成。当前授权允许本地处理，同版正式复审尚未获授权。"
                                : "正式收尾未完成，已保留待处理问题。";
                        const result = finish({ ...base, state: "BLOCKED", user_message: message, review,
                            package_directory: priorCandidate?.package_directory ?? null,
                            file_count: priorCandidate?.file_count ?? 0, spec_version: priorCandidate?.spec_version ?? null,
                            readiness: validation.readiness_evaluation.readiness_status,
                            issue_codes: pending.slice(0, 24), issue_count: pending.length, findings_to_follow: findings });
                        if (audit.formal_receipt && review === "BLOCKING") {
                            try {
                                rememberAutomaticCloseout(directory, authority, project, audit.formal_receipt, jobId, findings, epoch);
                            }
                            catch { /* The durable job and its blockers remain available if the native follow-up cannot be recorded. */ }
                        }
                        return result;
                    }
                    const package_directory = publishPrototypeExport(exportRoot(), artifact, "XMi-Auto-XSpec");
                    ensureCurrent(project);
                    return finish({ ...base, state: "WRITTEN", user_message: "开发文档已生成，可以交给 XDev。",
                        package_directory, file_count: artifact.files.length, spec_version: artifact.spec_version,
                        readiness: validation.readiness_evaluation.readiness_status,
                        achieved_level: validation.readiness_evaluation.target, review,
                        issue_codes: pending.slice(0, 24), issue_count: pending.length }, artifact.files.map(file => [file.path, file.sha256]));
                }
                catch (error) {
                    if (error instanceof DomainError && /^XSPEC_/u.test(error.code) && !/^XSPEC_EXPORT_/u.test(error.code))
                        return finish({ ...base, issue_codes: [error.code], issue_count: 1 });
                    throw error;
                }
            });
        },
    };
}
