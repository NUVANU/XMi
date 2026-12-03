import type { z } from "zod";
import type { AuditResult } from "../../packages/core/audit-service.ts";
import type { automaticFindingSchema } from "../../packages/core/automatic-output-contract.ts";
import type { Item,Project } from "../../packages/shared-types/domain.ts";
import type { FormalReviewReceipt } from "../mcp-server/formal-review-receipt.ts";

export type AutomaticFinding = z.infer<typeof automaticFindingSchema>;

function originalAction(statement: string): "REPAIR_SPEC" | "VERIFY_RUNTIME" | "WAIT_UPSTREAM" {
  if (/^(Implementation|Integration|Acceptance) evidence,\s*not an open product choice:/iu.test(statement)) return "VERIFY_RUNTIME";
  if (/\bcontract is not established\b|\bupstream contract\b/i.test(statement)) return "WAIT_UPSTREAM";
  return "REPAIR_SPEC";
}

function actionForFinding(finding: {statement: string; suggestion?: string | null}) {
  const action = originalAction(finding.statement);
  return action === "REPAIR_SPEC" && (/^(Verify\b|On the pinned\b)/iu.test(finding.suggestion ?? "") ||
    /\badd a no[- ]key case\b/iu.test(finding.suggestion ?? "")) ? "VERIFY_RUNTIME" : action;
}

export function currentReviewWork(audit: AuditResult, receipt?: FormalReviewReceipt): AutomaticFinding[] {
  if (!audit.formal_receipt) return [];
  const verified = receipt?.binding.run_id === audit.formal_receipt.run_id &&
    receipt.binding.bundle_sha256 === audit.formal_receipt.bundle_sha256 ? receipt.response.findings : [];
  return audit.findings.filter(finding => finding.severity === "BLOCKING" &&
    finding.category === "INDEPENDENT_SPEC_REVIEW").map(finding => ({id: finding.id,
    source_version: audit.product_model_version,
    action: actionForFinding(verified.find(row => row.severity === "BLOCKING" && row.statement === finding.message) ??
      {statement: finding.message}), affected_ids: finding.affected_ids}));
}

export const closeoutEvidenceScope = "规格修订、已确认规则的沿用、蓝图绑定和规格校验由 XMi 当轮继续。XDev 作业状态、独立开发审查和正式 QA 不作为这些步骤的前置条件。对每项实测要求先核对现有回执是否匹配对象、版本、范围和断言，匹配的按实际范围复用。只将缺少具体证明的条目标为待补，继续处理其他条目。正式就绪仍按当前快照的 XMi 门槛判断。";
export const followupWhenBlocked = "完成所有能独立处理的工作后，说明已完成什么、哪一条具体缺什么证明、以及证据到位后从哪一步接续。只有用户需要操作时才给出这一步操作，不要求回复「继续」来启动技术工作。";

export function formalAgentFollowup(project: Project, receipt: FormalReviewReceipt | undefined) {
  if (receipt?.binding.model_version !== project.model_version) return;
  const findings = receipt.response.findings.filter(finding => finding.severity === "BLOCKING");
  if (!findings.length) return;
  const work = findings.map(finding => ({
      id: finding.id,
      action: actionForFinding(finding),
      affected_ids: [...new Set(finding.affected_ids)].slice(0, 8),
      excerpt: (finding.suggestion ?? finding.statement).slice(0, 320),
    })).sort((a, b) => Number(b.action === "REPAIR_SPEC") - Number(a.action === "REPAIR_SPEC"));
  return {source_version: project.model_version, review_run_id: receipt.binding.run_id,
    work: work.slice(0, 8),
    remaining_count: Math.max(0, findings.length - 8),
    next_action: "本轮逐项处理已核验回执里的阻塞。先回读相关已确认条文、底座及已有回执，再用原生工具补可追溯的规格缺口，或运行当前已获授权的本地验收。审查建议只用于定位。只把需要新产品取舍的问题带回对应模块。还有未显示条目时用 xmi_audit_run 读取本版审计。汇总变更与证据并通过校验后再复审。输入未变时沿用现有回执。",
    evidence_scope: closeoutEvidenceScope,
    when_blocked: followupWhenBlocked,
  } as const;
}

const documentReferences = (item: Item | undefined) => (item?.source_refs ?? [])
  .filter(row => row.type === "document").map(row => row.ref);

/** A wording change is grounds for a new check, never proof of a fix. */
export function carriedReviewWork(receipt: FormalReviewReceipt, reviewed: Project, current: Project): AutomaticFinding[] {
  const earlier = new Map(reviewed.items.map(item => [item.id, item]));
  const now = new Map(current.items.map(item => [item.id, item]));
  return receipt.response.findings.filter(finding => finding.severity === "BLOCKING").map(finding => {
    let action: AutomaticFinding["action"] = actionForFinding(finding);
    if ((action === "VERIFY_RUNTIME" || action === "WAIT_UPSTREAM") && current.items.some(item => {
      const prior = earlier.get(item.id);
      return item.status === "CONFIRMED" && (finding.affected_ids.includes(item.id) ||
        item.links?.some(id => finding.affected_ids.includes(id))) &&
        documentReferences(item).some(ref => !documentReferences(prior).includes(ref));
    })) action = "RECHECK_EVIDENCE";
    if (action === "REPAIR_SPEC" && finding.affected_ids.some(id => {
      const before = earlier.get(id), after = now.get(id);
      return before?.status === "CONFIRMED" && after?.status === "CONFIRMED" && before.statement !== after.statement;
    })) action = "RECHECK_REVISIONS";
    return {id: finding.id, source_version: receipt.binding.model_version, action, affected_ids: [...new Set(finding.affected_ids)].sort()};
  });
}
