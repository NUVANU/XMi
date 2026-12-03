import { existsSync,lstatSync,readFileSync } from "node:fs";
import { isAbsolute,join } from "node:path";
import { z } from "zod";
import { fingerprint } from "../../packages/core/validation.ts";
import { boundedProjectJson,localProjectManifestSchema,projectDirectory,projectPath } from "../../packages/storage/project-files.ts";
import { sessionPattern,writeRecord } from "./adapter.ts";

const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const sessionId = z.string().regex(sessionPattern);
const turnProof = z.strictObject({turn: sessionId, digest: hash});
const recordSchema = z.strictObject({session: sessionId, root: z.string().refine(isAbsolute), project: z.string(),
  grant: turnProof, at: z.iso.datetime(), allowed: z.boolean(), formal: z.boolean(), answers: z.array(turnProof).max(32)});
export type AutomaticOutputAuthority = z.infer<typeof recordSchema>;

const key = (session: string) => sessionId.parse(session) + ".automatic-xspec";
const localGrant = "使用 XMi 自动输出本地 XSpec";
const modelGrant = localGrant + "，允许把规格交给本机配置的 Codex 模型正式复审";
const disabled = /^(?:停用\s*XMi\s*自动输出|退出\s*XMi\s*设计模式|停用\s*XMi)[。.!！]?$/iu;

export function readAutomaticAuthority(directory: string, session: string) {
  const path = join(directory, key(session) + ".json");
  if (!existsSync(path)) return undefined;
  if (!lstatSync(path).isFile() || lstatSync(path).size > 8192) return undefined;
  const record = recordSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  return record.session === session ? record : undefined;
}

function boundRoot(cwd?: string) {
  if (!cwd || !isAbsolute(cwd)) return undefined;
  const root = projectDirectory(cwd);
  if (!existsSync(root)) return undefined;
  const manifestPath = projectPath(root, ".xmi", "project.json");
  if (!existsSync(manifestPath)) return undefined;
  const manifest = localProjectManifestSchema.parse(boundedProjectJson(manifestPath));
  return manifest.project_id ? {root, project: manifest.project_id} : undefined;
}

/** Invoked only from the native user prompt hook. Keep hashes, never chat text. */
export function processAutomaticOutputPrompt(directory: string,
  event: {session_id: string; turn_id: string; cwd?: string; prompt: string}) {
  const session = event.session_id;
  const prior = readAutomaticAuthority(directory, session);
  const prompt = event.prompt.trim();
  if (disabled.test(prompt)) {
    if (prior?.allowed) writeRecord(directory, key(session), {...prior, allowed: false, answers: []});
    return "";
  }
  const [first, ...tail] = prompt.split(/\r?\n/u);
  const enabling = first === localGrant || first === modelGrant;
  if (!enabling && !prior?.allowed) return "";
  const scope = boundRoot(event.cwd);
  if (!scope) return enabling ? "XMi 自动输出需要先绑定当前项目的本地目录。" : "";
  const authority = enabling ? {...scope, session, grant: {turn: event.turn_id, digest: fingerprint(first)},
    at: new Date().toISOString(), allowed: true, formal: first === modelGrant, answers: [] as z.infer<typeof turnProof>[]}
    : prior!;
  if (authority.root !== scope.root || authority.project !== scope.project) return "";
  const answer = enabling ? tail.join("\n").trim() : prompt;
  if (answer && answer.length <= 4000) authority.answers = [
    ...authority.answers.filter(row => row.turn !== event.turn_id), {turn: event.turn_id, digest: fingerprint(answer.replace(/\r\n/gu, "\n"))},
  ].slice(-32);
  writeRecord(directory, key(session), authority);
  return "XMi 本地自动输出已启用。本次访谈回答引用为 " + event.turn_id +
    "。访谈完成后直接用 xmi_generate_xspec。已有项目可在同一入口提交有来源的验收关联，也可调用 xmi_finalize 处理技术收尾，无需关闭自动输出。已确认的内容无需再问。只有新的实质产品取舍使用原生确认；授权只覆盖本地时先做本地工作。";
}
