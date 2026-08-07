import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  inspectWordDocument,
  exportWordPdf,
  inspectDocxViaPdf,
  probeWordAvailability,
  listWinwordPids,
  WordComError,
} from "../src/documents/word-com.ts";
import { makeDocx } from "./helpers/docx-fixture.ts";

/**
 * Word COM 集成测试。
 *
 * 只在非 Windows 或 Word 未安装时跳过。本机已确认 Word 16.0 且
 * Word.Application COM 可实例化，因此这里必须真跑 —— 静默跳过等于
 * 赛前没验证过 docx 页数这条唯一可靠路径。
 */
const isWindows = process.platform === "win32";
const wordAvailable = isWindows ? await probeWordAvailability() : false;
const skipReason = !isWindows
  ? `非 Windows 平台（${process.platform}）`
  : wordAvailable
    ? undefined
    : "Word 未安装或 COM 未注册";

/** 单次 COM 调用实测约 6.5 秒，留足余量。 */
const COM_TIMEOUT = 180_000;

async function makeTempDocx(text: string): Promise<{ dir: string; path: string }> {
  const dir = await mkdtemp(join(tmpdir(), "wordcom-"));
  const path = join(dir, "fixture.docx");
  await writeFile(path, makeDocx({ text, marginsTwips: 1440 }));
  return { dir, path };
}

async function md5(path: string): Promise<string> {
  return createHash("md5").update(await readFile(path)).digest("hex");
}

/**
 * 轮询等待新增 WINWORD 进程退出。
 *
 * 不能一次性断言：实测正常调用结束后 PID 仍会在进程表中残留数秒才消失，
 * 单次检查会随机失败。
 */
async function waitForNoNewWinword(before: number[], timeoutMs = 20_000): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const current = await listWinwordPids();
    const added = current.filter((pid) => !before.includes(pid));
    if (added.length === 0) return [];
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  const current = await listWinwordPids();
  return current.filter((pid) => !before.includes(pid));
}

test("COM 探针能判定 Word 是否可用", { skip: !isWindows }, async () => {
  assert.equal(typeof (await probeWordAvailability()), "boolean");
});

test(
  "读取 docx 的页数、字数与页边距",
  { skip: skipReason, timeout: COM_TIMEOUT },
  async () => {
    const { dir, path } = await makeTempDocx("摘要\n关键词：优化 算法 灵敏度\n第一段正文。");
    const before = await listWinwordPids();

    try {
      const result = await inspectWordDocument(path);

      assert.ok(result.pageCount >= 1, `页数应至少为 1，实际 ${result.pageCount}`);
      assert.ok(result.wordCount > 0, `字数应大于 0，实际 ${result.wordCount}`);
      assert.equal(result.hasToc, false);

      // Word 默认页边距 25.4mm。必须保留小数：25.4 与 25.0 取整后同为 25，
      // 会放过页边距不足的论文。
      assert.equal(Math.round(result.marginsMm.top * 10) / 10, 25.4);
      assert.equal(Math.round(result.marginsMm.left * 10) / 10, 25.4);

      assert.ok(result.paragraphs.length >= 3, `段落数应至少 3，实际 ${result.paragraphs.length}`);
      assert.ok(result.paragraphs.every((item) => item.page >= 1));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    assert.deepEqual(await waitForNoNewWinword(before), [], "调用后不得残留新建的 WINWORD 进程");
  },
);

test(
  "中文段落经文件回传后不乱码",
  { skip: skipReason, timeout: COM_TIMEOUT },
  async () => {
    // 这是本任务最容易踩的坑：走 stdout 回传会得到「关键词：优�?算法」。
    const { dir, path } = await makeTempDocx("摘要\n关键词：优化 算法 灵敏度");

    try {
      const result = await inspectWordDocument(path);
      const joined = result.paragraphs.map((item) => item.text).join("\n");

      assert.match(joined, /关键词：优化 算法 灵敏度/);
      assert.equal([...joined].filter((char) => char === "\uFFFD").length, 0, "不得出现替换字符");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "只读打开不改变文件的 MD5",
  { skip: skipReason, timeout: COM_TIMEOUT },
  async () => {
    // MD5 闸门成立的前提：体检不能让已登记的哈希失效。
    const { dir, path } = await makeTempDocx("摘要");

    try {
      const before = await md5(path);
      const beforeMtime = (await stat(path)).mtimeMs;

      await inspectWordDocument(path);

      assert.equal(await md5(path), before, "只读打开后 MD5 不得改变");
      assert.equal((await stat(path)).mtimeMs, beforeMtime, "只读打开后 mtime 不得改变");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "导出 PDF 且中文完好",
  { skip: skipReason, timeout: COM_TIMEOUT },
  async () => {
    const { dir, path } = await makeTempDocx("摘要\n关键词：优化");
    const output = join(dir, "exported.pdf");
    const before = await listWinwordPids();

    try {
      await exportWordPdf(path, output);

      const bytes = await readFile(output);
      assert.ok(bytes.length > 1000, `导出的 PDF 过小：${bytes.length} 字节`);
      assert.equal(bytes.subarray(0, 5).toString(), "%PDF-");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    assert.deepEqual(await waitForNoNewWinword(before), []);
  },
);

test(
  "docx 经导出 PDF 复用 PDF 规则路径，并交叉校验页数",
  { skip: skipReason, timeout: COM_TIMEOUT },
  async () => {
    const { dir, path } = await makeTempDocx("摘要\n关键词：优化 算法");

    try {
      const { inspection, word } = await inspectDocxViaPdf(path);

      // 交叉校验：COM 统计的页数必须与导出 PDF 的页数一致。
      assert.equal(inspection.pageCount, word.pageCount);

      // 走 PDF 路径后必须具备几何信息，C05 页脚与 C14 页边距才能用同一套规则。
      assert.ok(inspection.pages.length >= 1);
      assert.equal(Math.round(inspection.pages[0]!.widthMm), 210);
      assert.equal(Math.round(inspection.pages[0]!.heightMm), 297);
      assert.equal(inspection.hasTextLayer, true);
      assert.match(inspection.rawText, /关键词/);

      // docx 的页边距应取 COM 的硬结论，而非 PDF 估算。
      assert.equal(Math.round(inspection.marginsMm!.top * 10) / 10, 25.4);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "临时 PDF 用后即删，不留残file",
  { skip: skipReason, timeout: COM_TIMEOUT },
  async () => {
    const { dir, path } = await makeTempDocx("摘要");

    try {
      const { temporaryPdfPath } = await inspectDocxViaPdf(path);
      await assert.rejects(stat(temporaryPdfPath), /ENOENT/, "临时 PDF 应已删除");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "文件不存在时给出明确错误码而非挂起",
  { skip: skipReason, timeout: COM_TIMEOUT },
  async () => {
    const before = await listWinwordPids();

    await assert.rejects(
      inspectWordDocument(join(tmpdir(), "不存在的文件-9f3a.docx")),
      (error: unknown) => {
        assert.ok(error instanceof WordComError);
        assert.equal(error.code, "WORD_OPEN_FAILED");
        return true;
      },
    );

    // 失败路径同样不得留下进程。
    assert.deepEqual(await waitForNoNewWinword(before), []);
  },
);

test(
  "超时只清理本次新建的 WINWORD，返回 WORD_TIMEOUT",
  { skip: skipReason, timeout: COM_TIMEOUT },
  async () => {
    const { dir, path } = await makeTempDocx("摘要");
    const before = await listWinwordPids();

    try {
      // 1ms 超时保证必然超时。
      await assert.rejects(
        inspectWordDocument(path, { timeoutMs: 1 }),
        (error: unknown) => {
          assert.ok(error instanceof WordComError);
          assert.equal(error.code, "WORD_TIMEOUT");
          return true;
        },
      );

      // 超时清理必须同时杀 PowerShell 子进程与新增 WINWORD。
      // 实测只杀子进程会留下仍占用文档的孤儿进程。
      assert.deepEqual(await waitForNoNewWinword(before), [], "超时后不得残留新建的 WINWORD");

      // 且不得留下 Word 的锁文件（~$ 前缀）。
      const { readdir } = await import("node:fs/promises");
      assert.deepEqual(
        (await readdir(dir)).filter((name) => name.startsWith("~$")),
        [],
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "用户已开的 Word 进程不被误杀",
  { skip: skipReason, timeout: COM_TIMEOUT },
  async () => {
    // 用快照语义间接验证：清理逻辑只针对不在快照内的 PID。
    // 若实现改成无条件 Stop-Process WINWORD，本用例会因快照内进程消失而失败。
    const { dir, path } = await makeTempDocx("摘要");
    const sentinel = await listWinwordPids();

    try {
      await inspectWordDocument(path, { timeoutMs: 1 }).catch(() => undefined);

      const after = await listWinwordPids();
      for (const pid of sentinel) {
        assert.ok(after.includes(pid), `快照内的 WINWORD ${pid} 不应被杀死`);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
