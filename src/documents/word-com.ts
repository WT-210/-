import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { DocumentInspection } from "./docx.ts";
import { inspectPdf } from "./pdf.ts";

/**
 * Word COM 适配器。
 *
 * 三条硬约束，每条都由实测教训得来：
 *
 * 1. 结果走 UTF-8 无 BOM 文件，不解析 stdout。stdout 会损坏中文，且设置
 *    Console::OutputEncoding 无效 —— 损坏发生在管道层。
 * 2. 超时必须同时杀 PowerShell 子进程与本次新增的 WINWORD PID。实测只杀
 *    子进程会留下仍占用文档的孤儿进程。
 * 3. 清理只针对快照外的 PID，绝不无条件 Stop-Process WINWORD —— 队员可能
 *    正开着论文，误杀会丢失未保存的修改。
 */

const SCRIPT_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "../../scripts/inspect-word.ps1");

/** 默认 75 秒。实测单次调用约 6.5 秒，留足冷启动与大文档余量。 */
const DEFAULT_TIMEOUT_MS = 75_000;

export type WordComErrorCode =
  | "WORD_NOT_INSTALLED"
  | "WORD_TIMEOUT"
  | "WORD_OPEN_FAILED"
  | "WORD_EXPORT_FAILED"
  | "WORD_PAGECOUNT_MISMATCH";

export class WordComError extends Error {
  readonly code: WordComErrorCode;
  readonly detail: string | undefined;

  constructor(code: WordComErrorCode, message: string, detail?: string) {
    super(message);
    this.name = "WordComError";
    this.code = code;
    this.detail = detail;
  }
}

export type WordInspection = {
  pageCount: number;
  wordCount: number;
  hasToc: boolean;
  marginsMm: { top: number; right: number; bottom: number; left: number };
  pageWidthMm: number;
  pageHeightMm: number;
  paragraphs: Array<{ text: string; page: number }>;
};

export type WordComOptions = {
  timeoutMs?: number;
};

/** 列出当前全部 WINWORD 进程 PID。 */
export async function listWinwordPids(): Promise<number[]> {
  const result = await runPowerShell(
    ["-NoProfile", "-NonInteractive", "-Command", "Get-Process WINWORD -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id"],
    10_000,
  );

  return result.stdout
    .split(/\r?\n/)
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

/** 探测 Word 是否可用。用于测试跳过判断与启动自检。 */
export async function probeWordAvailability(): Promise<boolean> {
  if (process.platform !== "win32") return false;

  const directory = await mkdtemp(join(tmpdir(), "wordprobe-"));
  const outPath = join(directory, "probe.json");

  try {
    await invokeScript(["-Mode", "probe", "-OutPath", outPath], 60_000, []);
    const payload = JSON.parse(await readFile(outPath, "utf8")) as { available?: boolean };
    return payload.available === true;
  } catch {
    return false;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function inspectWordDocument(path: string, options: WordComOptions = {}): Promise<WordInspection> {
  const directory = await mkdtemp(join(tmpdir(), "wordcom-"));
  const outPath = join(directory, "result.json");

  try {
    await invokeScript(
      ["-Mode", "inspect", "-Path", path, "-OutPath", outPath],
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      await listWinwordPids(),
    );

    const payload = JSON.parse(await readFile(outPath, "utf8")) as Partial<WordInspection> & { error?: string };
    if (payload.error !== undefined) {
      throw new WordComError("WORD_OPEN_FAILED", `Word 无法打开文档：${payload.error}`, payload.error);
    }

    return normalizeInspection(payload);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function exportWordPdf(path: string, outputPath: string, options: WordComOptions = {}): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "wordexport-"));
  const outPath = join(directory, "result.json");

  try {
    await invokeScript(
      ["-Mode", "export", "-Path", path, "-PdfPath", outputPath, "-OutPath", outPath],
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      await listWinwordPids(),
    );

    const payload = JSON.parse(await readFile(outPath, "utf8")) as { exported?: boolean; error?: string };
    if (payload.exported !== true) {
      throw new WordComError("WORD_EXPORT_FAILED", `导出 PDF 失败：${payload.error ?? "未知原因"}`, payload.error);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * docx 进入合规引擎的唯一入口。
 *
 * 先用 COM 取排版统计量，再导出 PDF 交给 inspectPdf 解析，使 C05 页脚位置、
 * C14 页边距等几何规则只有一套实现。若为 docx 单写一套几何判断，两套实现
 * 会随赛前改动逐渐分叉，导致同一篇论文以 PDF 和 docx 提交得到不同结论。
 *
 * 页数交叉校验不一致时抛错而不是猜：宁可报不可用，也不给一个可能错的页数 ——
 * 正文超 30 页是取消评奖资格级风险，误判代价太高。
 */
export async function inspectDocxViaPdf(
  path: string,
  options: WordComOptions = {},
): Promise<{ inspection: DocumentInspection; word: WordInspection; temporaryPdfPath: string }> {
  const word = await inspectWordDocument(path, options);

  const directory = await mkdtemp(join(tmpdir(), "docxpdf-"));
  const temporaryPdfPath = join(directory, "converted.pdf");

  try {
    await exportWordPdf(path, temporaryPdfPath, options);
    const inspection = await inspectPdf(await readFile(temporaryPdfPath));

    if (inspection.pageCount !== word.pageCount) {
      throw new WordComError(
        "WORD_PAGECOUNT_MISMATCH",
        `页数交叉校验不一致：Word 统计 ${word.pageCount} 页，导出 PDF 为 ${inspection.pageCount} 页。请改用 PDF 提交后复检。`,
      );
    }

    return {
      // docx 的页边距有 sectPr 与 COM 两个来源，都是硬结论，优先用 COM：
      // 它反映的是 Word 实际排版所用的值。
      inspection: { ...inspection, marginsMm: word.marginsMm, hasTocField: word.hasToc },
      word,
      temporaryPdfPath,
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function normalizeInspection(payload: Partial<WordInspection>): WordInspection {
  const margins = payload.marginsMm ?? { top: 0, right: 0, bottom: 0, left: 0 };

  return {
    pageCount: payload.pageCount ?? 0,
    wordCount: payload.wordCount ?? 0,
    hasToc: payload.hasToc ?? false,
    marginsMm: margins,
    pageWidthMm: payload.pageWidthMm ?? 0,
    pageHeightMm: payload.pageHeightMm ?? 0,
    // 过滤空段落：Word 会把空行也算作段落，混入后干扰摘要与附录的边界定位。
    paragraphs: (payload.paragraphs ?? []).filter((item) => item.text.trim() !== ""),
  };
}

/**
 * 调用 PowerShell 脚本，带超时与选择性进程清理。
 *
 * beforePids 是调用前的 WINWORD 快照。超时后只清理不在快照内的 PID。
 */
async function invokeScript(args: string[], timeoutMs: number, beforePids: number[]): Promise<void> {
  const result = await runPowerShell(
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", SCRIPT_PATH, ...args],
    timeoutMs,
  );

  if (result.timedOut) {
    // 关键：杀掉 PowerShell 子进程还不够。实测子进程死亡后 WINWORD 仍存活
    // 并继续占用文档，必须显式清理本次新增的 PID。
    await killNewWinword(beforePids);
    throw new WordComError("WORD_TIMEOUT", `Word 调用超过 ${timeoutMs}ms 未返回，已清理本次新建的进程。`);
  }

  if (result.stdout.includes("WORD_NOT_INSTALLED")) {
    throw new WordComError("WORD_NOT_INSTALLED", "本机未安装 Word 或 COM 未注册。docx 页数无法计算，请导出 PDF 后复检。");
  }
}

async function killNewWinword(beforePids: number[]): Promise<void> {
  const current = await listWinwordPids();
  const added = current.filter((pid) => !beforePids.includes(pid));
  if (added.length === 0) return;

  // 逐个按 PID 杀。绝不用 Stop-Process -Name WINWORD —— 那会杀掉队员正在
  // 编辑的论文窗口，丢失未保存内容。
  await runPowerShell(
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      added.map((pid) => `Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue`).join("; "),
    ],
    15_000,
  ).catch(() => undefined);
}

type PowerShellResult = { stdout: string; stderr: string; code: number | null; timedOut: boolean };

function runPowerShell(args: string[], timeoutMs: number): Promise<PowerShellResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("powershell.exe", args, { windowsHide: true });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.on("data", (chunk: string) => (stderr += chunk));

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    // unref 让超时定时器不阻止进程退出。
    timer.unref();

    child.once("error", (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });

    child.once("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ stdout, stderr, code, timedOut });
    });
  });
}
