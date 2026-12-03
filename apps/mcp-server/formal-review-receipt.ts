import { createHmac,randomBytes,randomUUID,timingSafeEqual } from "node:crypto";
import { existsSync,linkSync,lstatSync,mkdirSync,readFileSync,readdirSync,unlinkSync,writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { requireCondition } from "../../packages/core/errors.ts";
import type { ReviewCoverage,ReviewSubject } from "../../packages/core/formal-review-coverage.ts";
import { planFormalCoverage,reviewSubjectSchema } from "../../packages/core/formal-review-coverage.ts";
import { replay } from "../../packages/core/project-service.ts";
import type { ReviewBundle,ReviewHistorySource } from "../../packages/core/spec-review-service.ts";
import { buildReviewBundle,reviewPolicyFingerprint,specReviewResponseSchema,validateReviewBundle,validateReviewResponse } from "../../packages/core/spec-review-service.ts";
import { canonical,fingerprint } from "../../packages/core/validation.ts";
import type { DomainEvent,Project } from "../../packages/shared-types/domain.ts";
import { codexFormalPrompt,codexHostProofSchema,codexIsolation,formalScopeFingerprint } from "./codex-formal-proof.ts";
import { previousFormalBundles } from "./prior-formal-policy.ts";
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const bindingSchema = z.strictObject({
    run_id: z.uuid(), nonce: hash, project_id: z.string().regex(/^XMI-[A-Z0-9-]+$/u),
    model_version: z.number().int().positive(), snapshot_sha256: hash, bundle_sha256: hash, material_sha256: hash,
    candidate_sha256: hash, policy_sha256: hash, baseline: reviewSubjectSchema.optional(),
});
export type FormalReviewBinding = z.infer<typeof bindingSchema>;
export function formalReviewBinding(bundle: ReviewBundle): FormalReviewBinding {
    return bindingSchema.parse({ run_id: randomUUID(), nonce: randomBytes(32).toString("hex"), project_id: bundle.project_id,
        model_version: bundle.product_model_version, snapshot_sha256: bundle.model_sha256, bundle_sha256: bundle.bundle_sha256,
        material_sha256: bundle.material_sha256, candidate_sha256: bundle.candidate_sha256, policy_sha256: bundle.policy_sha256,
        ...(bundle.incremental ? { baseline: bundle.incremental.baseline } : {}) });
}
const receiptSchema = z.strictObject({
    schema_version: z.enum(["XMI-WINDOWS-FORMAL-SPEC-REVIEW/1", "XMI-CODEX-HOST-FORMAL-SPEC-REVIEW/1"]),
    binding: bindingSchema, completed_at: z.iso.datetime(), executable_sha256: hash,
    isolation: z.discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("WINDOWS_APPCONTAINER_AND_TOOL_FREE_HOST"), evidence_sha256: hash }),
        z.strictObject({ kind: z.literal(codexIsolation), evidence_sha256: hash, host: codexHostProofSchema })
    ]),
    native: z.strictObject({ thread_id: z.string().min(1), turn_id: z.string().min(1), message_id: z.string().min(1),
        model: z.string().min(1), response_sha256: hash }),
    response: specReviewResponseSchema,
}).refine(receipt => (receipt.isolation.kind === codexIsolation) ===
    (receipt.schema_version === "XMI-CODEX-HOST-FORMAL-SPEC-REVIEW/1"));
export type FormalReviewReceipt = z.infer<typeof receiptSchema>;
const envelopeSchema = z.strictObject({ receipt: receiptSchema, mac: hash });
const reference = ({ binding }: FormalReviewReceipt): ReviewSubject => ({
    run_id: binding.run_id, model_version: binding.model_version, snapshot_sha256: binding.snapshot_sha256, bundle_sha256: binding.bundle_sha256,
});
const clean = (receipt: FormalReviewReceipt) => !receipt.response.unresolved_ids.length &&
    receipt.response.findings.every(finding => finding.severity !== "BLOCKING");
const maxCoverageDepth = 8;
type VerifiedReceipt = {
    bundle: ReviewBundle;
    receipt: FormalReviewReceipt;
    coverage?: ReviewCoverage;
    depth: number;
};
function checkedReceipt(value: unknown, bundle: ReviewBundle): FormalReviewReceipt {
    const receipt = receiptSchema.parse(value);
    const subject = { ...formalReviewBinding(bundle), run_id: receipt.binding.run_id, nonce: receipt.binding.nonce };
    requireCondition(canonical(receipt.binding) === canonical(subject), "FORMAL_REVIEW_RECEIPT_BINDING");
    if (receipt.isolation.kind === codexIsolation) {
        const proof = receipt.isolation.host;
        const { prompt, material } = codexFormalPrompt(bundle, receipt.binding.run_id, receipt.binding.nonce);
        requireCondition(receipt.isolation.evidence_sha256 === fingerprint(proof) && proof.run_nonce === receipt.binding.nonce &&
            proof.input_sha256 === fingerprint(prompt) && proof.output_schema_sha256 === fingerprint(material.outputSchema) &&
            proof.scope_sha256 === formalScopeFingerprint(bundle) && proof.observed_response_sha256 === receipt.native.response_sha256 &&
            proof.thread_id === receipt.native.thread_id && proof.turn_id === receipt.native.turn_id && proof.message_id === receipt.native.message_id, "FORMAL_REVIEW_HOST_PROOF_BINDING");
    }
    validateReviewResponse(bundle, receipt.response);
    return receipt;
}
function publishOnce(path: string, value: string | Buffer) {
    const temporary = `${path}.${randomUUID()}.tmp`;
    writeFileSync(temporary, value, { flag: "wx", mode: 0o600, flush: true });
    try {
        linkSync(temporary, path);
    }
    finally {
        unlinkSync(temporary);
    }
}
/** Local trusted broker storage. There is no MCP tool for submitting receipts or proof flags. */
export class FormalReviewReceipts {
    private readonly directory: string;
    constructor(directory: string) { this.directory = directory; }
    private snapshotPath(project: Project) {
        return join(this.directory, fingerprint({ project: project.project_id, snapshot: fingerprint(project) }));
    }
    private path(project: Project, bundle: ReviewBundle, history?: ReviewHistorySource) {
        const snapshot = this.snapshotPath(project);
        return history ? join(snapshot, `${bundle.bundle_sha256}.json`) : snapshot + ".json";
    }
    private key(create = false) {
        const path = join(this.directory, "receipt.key");
        if (create) {
            mkdirSync(this.directory, { recursive: true });
            try {
                publishOnce(path, randomBytes(32));
            }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "EEXIST")
                    throw error;
            }
        }
        requireCondition(lstatSync(path).isFile(), "FORMAL_REVIEW_KEY_INVALID");
        const key = readFileSync(path);
        requireCondition(key.length === 32, "FORMAL_REVIEW_KEY_INVALID");
        return key;
    }
    private authenticated(path: string): FormalReviewReceipt | null {
        try {
            const stat = lstatSync(path);
            requireCondition(stat.isFile() && stat.size <= 512 * 1024, "FORMAL_REVIEW_RECEIPT_INVALID");
            const signed = envelopeSchema.parse(JSON.parse(readFileSync(path, "utf8")));
            const authenticated = createHmac("sha256", this.key()).update(canonical(signed.receipt)).digest();
            requireCondition(timingSafeEqual(authenticated, Buffer.from(signed.mac, "hex")), "FORMAL_REVIEW_RECEIPT_SIGNATURE");
            return signed.receipt;
        }
        catch {
            return null;
        }
    }
    private exact(project: Project, bundle: ReviewBundle, history?: ReviewHistorySource): FormalReviewReceipt | null {
        const receipt = this.authenticated(this.path(project, bundle, history));
        try {
            return receipt ? checkedReceipt(receipt, bundle) : null;
        }
        catch {
            return null;
        }
    }
    private currentBundle(project: Project, history?: ReviewHistorySource, expectedRegistration?: string) {
        requireCondition(!expectedRegistration, "PRIVATE_PROJECT_EXTENSION_NOT_DISTRIBUTED");
        const events = history?.history(project.project_id), frozenHistory = events ? { history: () => events } : undefined;
        const bundle = buildReviewBundle(project, undefined, frozenHistory);
        return { bundle, localInputs: undefined, base_bundle_sha256: bundle.bundle_sha256 };
    }
    private rebuildDelta(full: ReviewBundle, baseline: ReviewSubject, events: DomainEvent[], limit: number) {
        if (limit <= 0 || baseline.model_version >= full.product_model_version || full.local_input_paths)
            return;
        const before = events.filter(event => event.version <= baseline.model_version);
        if (!before.length || before.at(-1)!.version !== baseline.model_version)
            return;
        const old = replay(before);
        if (old.project_id !== full.project_id || fingerprint(old) !== baseline.snapshot_sha256 || false)
            return;
        const previous = this.authenticated(join(this.snapshotPath(old), baseline.bundle_sha256 + ".json"));
        if (!previous || canonical(reference(previous)) !== canonical(baseline) || !clean(previous))
            return;
        const base = buildReviewBundle(old, undefined, { history: () => before });
        const verified = this.verifyStored(base, previous, before, limit - 1);
        if (!verified)
            return;
        const plan = planFormalCoverage(base, full, baseline, events.filter(event => event.version > baseline.model_version));
        if (plan)
            return { plan, previous: verified, depth: verified.depth + 1 };
    }
    private verifyStored(full: ReviewBundle, receipt: FormalReviewReceipt, events: DomainEvent[], limit: number): VerifiedReceipt | undefined {
        try {
            const baseline = receipt.binding.baseline;
            if (!baseline) {
                const exact = [full, ...previousFormalBundles(full)].find(bundle => bundle.bundle_sha256 === receipt.binding.bundle_sha256);
                return exact && { bundle: exact, receipt: checkedReceipt(receipt, exact), depth: 0 };
            }
            const rebuilt = this.rebuildDelta(full, baseline, events, limit);
            const delta = rebuilt?.plan.delta;
            if (!delta || !rebuilt)
                return;
            const equivalent = [delta, ...previousFormalBundles(delta)].find(bundle => bundle.bundle_sha256 === receipt.binding.bundle_sha256);
            if (!equivalent)
                return;
            return { bundle: equivalent, receipt: checkedReceipt(receipt, equivalent), depth: rebuilt.depth, coverage: {
                    kind: "INCREMENTAL", current_bundle_sha256: full.bundle_sha256, current_snapshot_sha256: full.model_sha256,
                    coverage_sha256: rebuilt.plan.coverage_sha256, baseline, reviewed_increment: reference(receipt),
                } };
        }
        catch {
            return;
        }
    }
    private currentReceipt(project: Project, full: ReviewBundle, history?: ReviewHistorySource): VerifiedReceipt | undefined {
        for (const bundle of history ? [full, ...previousFormalBundles(full)] : [full]) {
            const receipt = this.exact(project, bundle, history);
            if (receipt)
                return { bundle, receipt, depth: 0 };
        }
        if (!history || full.local_input_paths)
            return;
        const path = this.snapshotPath(project);
        if (!existsSync(path))
            return;
        const events = history.history(project.project_id);
        const files = readdirSync(path, { withFileTypes: true }).filter(file => file.isFile() && /^[a-f0-9]{64}\.json$/u.test(file.name));
        const records = files.flatMap(file => {
            const receipt = this.authenticated(join(path, file.name));
            return receipt?.binding.baseline && receipt.binding.bundle_sha256 + ".json" === file.name ? [receipt] : [];
        });
        for (const receipt of records.sort((a, b) => b.completed_at.localeCompare(a.completed_at))) {
            const verified = this.verifyStored(full, receipt, events, maxCoverageDepth);
            if (verified)
                return verified;
        }
    }
    read(project: Project, history?: ReviewHistorySource, expectedRegistration?: string): FormalReviewReceipt | null {
        const snapshot = this.snapshotPath(project);
        try {
            if (!existsSync(history ? snapshot : snapshot + ".json"))
                return null;
            const { bundle } = this.currentBundle(project, history, expectedRegistration);
            ;
            return expectedRegistration ? this.exact(project, bundle, history) : this.currentReceipt(project, bundle, history)?.receipt ?? null;
        }
        catch {
            return null;
        }
    }
    /** Reconstruct old bytes for verification only. Current readiness uses read(). */
    readHistorical(project: Project, history: ReviewHistorySource): FormalReviewReceipt | null {
        if (!existsSync(this.snapshotPath(project)))
            return null;
        try {
            for (const projection of ["PRE_APPROVED_SCOPE_VIEW", "PRE_REVISION_PROVENANCE"] as const) {
                const previous = buildReviewBundle(project, undefined, history, projection);
                for (const bundle of previousFormalBundles(previous)) {
                    const receipt = this.exact(project, bundle, history);
                    if (receipt)
                        return receipt;
                }
            }
        }
        catch {
            return null;
        }
        return null;
    }
    /** An earlier authenticated review is work to revisit, never current assurance. */
    priorForWork(project: Project, history: ReviewHistorySource): {
        receipt: FormalReviewReceipt;
        reviewed: Project;
    } | null {
        if (!existsSync(this.directory))
            return null;
        const candidates: FormalReviewReceipt[] = [];
        for (const folder of readdirSync(this.directory, { withFileTypes: true })) {
            if (!folder.isDirectory() || !/^[a-f0-9]{64}$/u.test(folder.name))
                continue;
            const path = join(this.directory, folder.name);
            for (const file of readdirSync(path, { withFileTypes: true })) {
                if (!file.isFile() || !/^[a-f0-9]{64}\.json$/u.test(file.name))
                    continue;
                const receipt = this.authenticated(join(path, file.name));
                const binding = receipt?.binding;
                if (receipt && binding?.project_id === project.project_id && binding.model_version < project.model_version &&
                    folder.name === fingerprint({ project: binding.project_id, snapshot: binding.snapshot_sha256 }) &&
                    file.name === binding.bundle_sha256 + ".json")
                    candidates.push(receipt);
            }
        }
        if (!candidates.length)
            return null;
        const events = history.history(project.project_id);
        for (const receipt of candidates.sort((a, b) => b.binding.model_version - a.binding.model_version ||
            b.completed_at.localeCompare(a.completed_at))) {
            try {
                const before = replay(events.filter(event => event.version <= receipt.binding.model_version));
                if (before.model_version === receipt.binding.model_version && fingerprint(before) === receipt.binding.snapshot_sha256)
                    return { receipt, reviewed: before };
            }
            catch {
                continue;
            }
        }
        return null;
    }
    revision(project: Project): string {
        const path = this.snapshotPath(project);
        try {
            if (!existsSync(path) || !lstatSync(path).isDirectory())
                return "absent";
            return fingerprint(readdirSync(path).filter(name => /^[a-f0-9]{64}\.json$/u.test(name)).sort().map(name => {
                const file = lstatSync(join(path, name));
                return [name, file.size, file.mtimeMs, file.ctimeMs];
            }));
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT")
                return "changed";
            throw error;
        }
    }
    previousForSnapshot(project: Project, bundle: ReviewBundle): FormalReviewReceipt | null {
        const snapshot = this.snapshotPath(project);
        const files = [snapshot + ".json"];
        if (existsSync(snapshot) && lstatSync(snapshot).isDirectory()) {
            files.push(...readdirSync(snapshot).filter(name => /^[a-f0-9]{64}\.json$/u.test(name)).map(name => join(snapshot, name)));
        }
        const sameSnapshot = files.map(path => this.authenticated(path)).filter((receipt): receipt is FormalReviewReceipt => !!receipt &&
            receipt.binding.project_id === bundle.project_id && receipt.binding.model_version === bundle.product_model_version &&
            receipt.binding.snapshot_sha256 === bundle.model_sha256 && receipt.binding.bundle_sha256 !== bundle.bundle_sha256);
        return sameSnapshot.sort((a, b) => b.completed_at.localeCompare(a.completed_at))[0] ?? null;
    }
    prepare(project: Project, history: ReviewHistorySource, earlier?: ReturnType<FormalReviewReceipts["priorForWork"]>, expectedRegistration?: string) {
        const prepared = this.currentBundle(project, history, expectedRegistration);
        let { bundle } = prepared;
        const { localInputs } = prepared;
        const localInputsRequired = false;
        const exactReceipt = expectedRegistration ? this.exact(project, bundle, history) : null;
        const current: VerifiedReceipt | undefined = expectedRegistration ? (exactReceipt ? { receipt: exactReceipt, bundle, depth: 0 } : undefined)
            : !localInputsRequired || localInputs ? this.currentReceipt(project, bundle, history) : undefined;
        let receipt = current?.receipt ?? null, coverage = current?.coverage;
        if (current)
            bundle = current.bundle;
        if (!receipt && !localInputsRequired && !this.previousForSnapshot(project, bundle)) {
            const prior = earlier === undefined ? this.priorForWork(project, history) : earlier;
            if (prior && clean(prior.receipt)) {
                const baseline = reference(prior.receipt);
                let increment;
                try {
                    increment = this.rebuildDelta(bundle, baseline, history.history(project.project_id), maxCoverageDepth);
                }
                catch { /* The earlier material cannot be reproduced. The complete current bundle remains available. */ }
                if (increment?.plan.delta)
                    bundle = increment.plan.delta;
                else if (increment) {
                    coverage = { kind: "REUSED", current_bundle_sha256: bundle.bundle_sha256, current_snapshot_sha256: bundle.model_sha256,
                        coverage_sha256: increment.plan.coverage_sha256, baseline };
                    receipt = increment.previous.receipt;
                }
            }
        }
        const previous = receipt ? null : this.previousForSnapshot(project, bundle);
        const historical = previous ? this.readHistorical(project, history) : null;
        const manifest = JSON.parse(bundle.candidate.files.find(file => file.path === "manifest.json")!.content);
        const proof = manifest.producer_evidence as {
            source_coverage: "COMPLETE" | "PARTIAL" | "UNAVAILABLE";
            item_confirmations: {
                item_id: string;
                event: object | null;
            }[];
            mode_selection: {
                event: object | null;
            };
            scope_dispositions: {
                event: object | null;
            }[];
        };
        const previousUnresolved = new Set(previous?.response.unresolved_ids ?? []);
        const recovered = proof.item_confirmations.filter(row => previousUnresolved.has(row.item_id) && row.event);
        const recovery = {
            source_coverage: proof.source_coverage,
            verified_item_count: proof.item_confirmations.filter(row => row.event).length,
            mode_verified: proof.mode_selection.event !== null,
            verified_scope_count: proof.scope_dispositions.filter(row => row.event).length,
            previous_run_id: previous?.binding.run_id ?? null,
            recovered_confirmation_count: recovered.length,
            previous_unresolved_count: previousUnresolved.size,
            needs_formal_review: !receipt,
        };
        return { bundle, receipt, coverage, recovery, localInputs, localInputsRequired, base_bundle_sha256: prepared.base_bundle_sha256,
            historical_receipt: historical ? {
                run_id: historical.binding.run_id, bundle_sha256: historical.binding.bundle_sha256,
                material_sha256: historical.binding.material_sha256,
            } : null };
    }
    hasRecord(project: Project): boolean {
        const snapshot = this.snapshotPath(project);
        return existsSync(snapshot) || existsSync(snapshot + ".json");
    }
    verifyBundle(bundle: ReviewBundle, project: Project, history?: ReviewHistorySource) {
        requireCondition(!bundle.local_input_paths, "PRIVATE_PROJECT_EXTENSION_NOT_DISTRIBUTED");
        const localInputs = undefined;
        requireCondition(true, "FORMAL_REVIEW_LOCAL_INPUTS_REQUIRED");
        if (!bundle.incremental)
            return validateReviewBundle(bundle, project, history, localInputs);
        requireCondition(history && !localInputs && bundle.project_id === project.project_id &&
            bundle.model_sha256 === fingerprint(project), "SPEC_REVIEW_STALE");
        const full = buildReviewBundle(project, undefined, history);
        const rebuilt = this.rebuildDelta(full, bundle.incremental.baseline, history.history(project.project_id), maxCoverageDepth);
        requireCondition(rebuilt?.plan.delta && canonical(rebuilt.plan.delta) === canonical(bundle), "SPEC_REVIEW_BUNDLE_INVALID");
        return rebuilt.plan.delta;
    }
    publish(value: unknown, bundle: ReviewBundle, readCurrent: () => Project, history?: ReviewHistorySource): FormalReviewReceipt {
        const project = readCurrent();
        requireCondition(bundle.policy_sha256 === reviewPolicyFingerprint(), "FORMAL_REVIEW_POLICY_CHANGED");
        this.verifyBundle(bundle, project, history);
        const receipt = checkedReceipt(value, bundle), path = this.path(project, bundle, history);
        const mac = createHmac("sha256", this.key(true)).update(canonical(receipt)).digest("hex");
        if (history)
            mkdirSync(this.snapshotPath(project), { recursive: true });
        try {
            publishOnce(path, canonical({ receipt, mac }));
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST")
                throw error;
            requireCondition(canonical(this.exact(project, bundle, history)) === canonical(receipt), "FORMAL_REVIEW_RECEIPT_EXISTS");
        }
        return receipt;
    }
}
