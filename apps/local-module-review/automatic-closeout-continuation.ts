import { existsSync,lstatSync,readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { fingerprint } from "../../packages/core/validation.ts";
import type { Project } from "../../packages/shared-types/domain.ts";
import { projectPath } from "../../packages/storage/project-files.ts";
import { nativeInterruption,withReviewLock,writeRecord } from "./adapter.ts";
import type { AutomaticOutputAuthority } from "./automatic-output-authority.ts";
import { readAutomaticAuthority } from "./automatic-output-authority.ts";
import type { AutomaticFinding } from "./automatic-review-work.ts";

const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const recordSchema = z.strictObject({project: z.string().regex(/^XMI-[A-Z0-9-]+$/u), version: z.number().int().positive(),
  snapshot: hash, review: z.uuid().nullable(), job: hash, turn: z.uuid(), grant: hash,
  epoch: z.string(), at: z.number().int(), count: z.number().int().positive(), consumed: z.boolean()});
const key = (session: string) => session + ".automatic-closeout-continuation";
const latestTurn = (authority: AutomaticOutputAuthority) => authority.answers.at(-1)?.turn ?? authority.grant.turn;

function readRecord(directory: string, session: string) {
  const path = join(directory, key(session) + ".json");
  if (!existsSync(path)) return;
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 4096) return;
  return recordSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}

/** Run while the automatic job's native session lock is held. */
export function rememberAutomaticCloseout(directory: string, authority: AutomaticOutputAuthority, project: Project,
  review: {run_id: string; snapshot_sha256: string}, job: string, findings: AutomaticFinding[], epoch: string) {
  if (fingerprint(project) !== review.snapshot_sha256) return;
  const count = findings.filter(row => row.action === "VERIFY_RUNTIME" || row.action === "REPAIR_SPEC").length;
  if (!count) return;
  remember(directory, authority, project, review.run_id, job, epoch, count);
}

/** The already-authorized job was dispatched for the newly validated snapshot. */
export function rememberFormalReviewDispatch(directory: string, authority: AutomaticOutputAuthority, project: Project,
  job: string, epoch: string) {
  remember(directory, authority, project, null, job, epoch, 1);
}

function remember(directory: string, authority: AutomaticOutputAuthority, project: Project, review: string | null,
  job: string, epoch: string, count: number) {
  if (!authority.allowed || !authority.formal || authority.project !== project.project_id) return;
  const snapshot = fingerprint(project);
  const previous = readRecord(directory, authority.session);
  if (previous?.snapshot === snapshot && previous.review === review && previous.consumed) return;
  const record = recordSchema.parse({project: project.project_id, version: project.model_version,
    snapshot, review, job, turn: latestTurn(authority), grant: fingerprint(authority.grant),
    epoch, at: Date.now(), count, consumed: false});
  writeRecord(directory, key(authority.session), record);
}

export function consumeAutomaticCloseout(directory: string, session: string): Record<string, unknown> {
  if (!existsSync(join(directory, key(session) + ".json"))) return {};
  return withReviewLock(directory, session, () => {
    const record = readRecord(directory, session), authority = readAutomaticAuthority(directory, session);
    if (!record || record.consumed || Date.now() - record.at > 60 * 60_000 || !authority?.allowed || !authority.formal ||
      authority.project !== record.project || latestTurn(authority) !== record.turn ||
      fingerprint(authority.grant) !== record.grant || nativeInterruption(directory, session) !== record.epoch) return {};
    const database = projectPath(authority.root, ".xmi", "xmi-state.sqlite");
    if (!existsSync(database)) return {};
    const db = new DatabaseSync(database, {readOnly: true, timeout: 0});
    try {
      const row = db.prepare("SELECT body FROM snapshots WHERE project_id=?").get(record.project);
      if (typeof row?.body !== "string" || Buffer.byteLength(row.body) > 8 * 1024 * 1024 ||
        fingerprint(JSON.parse(row.body)) !== record.snapshot) return {};
    } finally {db.close();}
    writeRecord(directory, key(session), {...record, consumed: true});
    if (record.review === null) return {decision: "block", reason: `XMi 已沿用原批准修正旧条文、续绑并校验第 ${record.version} 版，正式复审已提交。请在本回合用原 xmi_generate_xspec 参数跟进这一个作业 ${record.job}，在现有审查时限内读回同一快照的状态。复用有效回执，无需再确认，不重启审查，不修改 M8 门槛。若结果有阻塞，先处理已授权且可核对的工作，再逐项说明实际仍缺的证据。`};
    return {decision: "block", reason: `XMi 第 ${record.version} 版的自动交付作业 ${record.job} 已收到正式复审回执，${record.count} 项本轮还有可核对动作。请就地继续一次：复用已有同范围证据，补能由 XMi 完成的规格与证据关联。对当前已获授权、可安全执行的本地验收，先确认实际前置条件。宿主已拒绝、超出权限或缺现成实现时，只保留该条具体缺口。完成独立工作后再报告，不要求用户回复「继续」，不重复审查同一快照，不启动产品开发或绕过宿主。只有实际有变化且本地校验通过时才继续评估新快照。`};
  });
}
