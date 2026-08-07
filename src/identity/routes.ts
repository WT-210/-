import type { LocalConfig } from "../config.ts";
import { sendError, sendJson, type Router } from "../http/router.ts";
import type { UploadStore } from "../staging/upload-store.ts";
import { scanIdentity, type IdentityFinding } from "./scanner.ts";

/**
 * 身份泄露扫描路由。
 *
 * 扫描针对暂存区里的那一对文件，与合规体检、MD5 登记完全同源 —— 若各自扫描
 * 不同的字节，报告就无法证明「将要提交的那份文件」是干净的。
 */

export type IdentityReport = {
  generatedAt: string;
  /** 黑名单是否为空。为空时报告的可信度大幅下降，必须让人看见。 */
  blacklistConfigured: boolean;
  scanned: Array<{ kind: string; filename: string }>;
  findings: IdentityFinding[];
  summary: { error: number; warning: number };
  /** 未扫描到的面，如 RAR 内部、加密条目。 */
  notes: string[];
};

export function registerIdentityRoutes(router: Router, store: UploadStore, getConfig: () => LocalConfig): void {
  router.post("/api/identity/scan", async (_req, res) => {
    const files = store.list();
    if (files.length === 0) {
      sendError(res, 400, "暂存区没有文件。请先上传论文或支撑材料。");
      return;
    }

    const config = getConfig();
    const findings: IdentityFinding[] = [];
    const scanned: Array<{ kind: string; filename: string }> = [];
    const notes: string[] = [];

    for (const file of files) {
      const bytes = await store.read(file.kind);
      if (bytes === undefined) {
        notes.push(`${file.filename} 暂存文件已丢失，未能扫描。`);
        continue;
      }

      findings.push(...(await scanIdentity({ filename: file.filename, data: bytes }, config.identityBlacklist)));
      scanned.push({ kind: file.kind, filename: file.filename });
    }

    if (config.identityBlacklist.length === 0) {
      notes.push(
        "身份黑名单为空，校名与姓名未被检查。请在 config.json 填入校名、赛区名、三人姓名及拼音、学号后重新扫描。",
      );
    }

    const report: IdentityReport = {
      generatedAt: new Date().toISOString(),
      blacklistConfigured: config.identityBlacklist.length > 0,
      scanned,
      findings,
      summary: {
        error: findings.filter((finding) => finding.severity === "error").length,
        warning: findings.filter((finding) => finding.severity === "warning").length,
      },
      notes,
    };

    sendJson(res, 200, { ok: true, report });
  });

  router.get("/api/identity/config", (_req, res) => {
    const config = getConfig();
    // 绝不回显黑名单内容：那正是需要保护的身份信息，而接口响应可能被截图或缓存。
    sendJson(res, 200, {
      ok: true,
      blacklistSize: config.identityBlacklist.length,
      greenDomains: config.network.greenDomains.length,
      redDomains: config.network.redDomains.length,
    });
  });
}
