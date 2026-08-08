import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { listWinwordPids, WordComError } from "../documents/word-com.ts";

const SCRIPT_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "../../scripts/export-ai-report.ps1");

export async function exportAiUsagePdf(html: string, outputPath: string, timeoutMs = 75_000): Promise<void> {
  if (process.platform !== "win32") throw new WordComError("WORD_NOT_INSTALLED", "AI 使用详情 PDF 导出需要 Windows 与 Microsoft Word。");
  const directory = await mkdtemp(join(tmpdir(), "ai-report-"));
  const htmlPath = join(directory, "report.html");
  const resultPath = join(directory, "result.json");
  const pdfPath = resolve(outputPath);
  const beforePids = await listWinwordPids();
  await writeFile(htmlPath, html, "utf8");

  try {
    const result = await runPowerShell([
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", SCRIPT_PATH,
      "-HtmlPath", htmlPath, "-PdfPath", pdfPath, "-OutPath", resultPath,
    ], timeoutMs);
    if (result.timedOut) {
      await killNewWordProcesses(beforePids);
      throw new WordComError("WORD_TIMEOUT", `AI 使用详情导出超过 ${timeoutMs}ms，已清理本次新建的 Word 进程。`);
    }
    const payload = JSON.parse(await readFile(resultPath, "utf8")) as { exported?: boolean; code?: "WORD_NOT_INSTALLED" | "WORD_EXPORT_FAILED"; error?: string };
    if (payload.exported !== true) {
      const code = payload.code ?? "WORD_EXPORT_FAILED";
      throw new WordComError(code, `AI 使用详情 PDF 导出失败：${payload.error ?? "未知错误"}`);
    }
  } catch (error) {
    if (error instanceof WordComError) throw error;
    throw new WordComError("WORD_NOT_INSTALLED", `无法调用 Microsoft Word：${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function killNewWordProcesses(beforePids: number[]): Promise<void> {
  const added = (await listWinwordPids()).filter((pid) => !beforePids.includes(pid));
  if (added.length === 0) return;
  await runPowerShell(["-NoProfile", "-NonInteractive", "-Command", added.map((pid) => `Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue`).join("; ")], 15_000).catch(() => undefined);
}

function runPowerShell(args: string[], timeoutMs: number): Promise<{ timedOut: boolean }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("powershell.exe", args, { windowsHide: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    timer.unref();
    child.once("error", (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.once("close", () => {
      clearTimeout(timer);
      resolvePromise({ timedOut });
    });
  });
}
