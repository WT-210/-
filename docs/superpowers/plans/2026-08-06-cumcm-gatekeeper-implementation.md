# 国赛守门员工具站 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 构建一套三人局网共用的本地工具站，完成 2026 数模国赛论文合规体检、身份泄露扫描、MD5 双闸门、opencode 数模工作流及 AI 使用详情 PDF 导出。

**Architecture:** 单个 Node.js 服务提供原生 Web 页面与 JSON API，通过官方 SDK 连接仅监听回环地址的 opencode server。检查器把 PDF、docx、ZIP 统一转换为结构化检查输入；Word 专属排版信息由带超时的 COM 子进程提供；状态保存在 `data/` 下的普通 JSON 文件中。

**Tech Stack:** Node.js 24.18.1、原生 TypeScript、`node:http`、`node:test`、`@opencode-ai/sdk@1.18.14`、`pdfjs-dist@4.10.38`、Microsoft Word COM、原生 HTML/CSS/JavaScript。

## Global Constraints

- 运行时固定为 Node.js `>=24.18.1`；`.ts` 文件直接由 Node 执行，不引入 TypeScript 编译步骤。
- **受类型擦除限制，禁用以下 TypeScript 语法**（实测 Node 24.18.1 抛 `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`）：
  - `enum` —— 改用 `as const` 联合类型（如 `FindingStatus`）。
  - 构造函数参数属性（`constructor(private x: T)`）—— 必须显式声明字段再在构造体内赋值。
  - `namespace`、`declare module` 等需要代码生成的结构。
  - 无编译器兜底，此约束靠代码评审保证；违反只会在运行该文件时才暴露。
- 生产依赖只允许 `@opencode-ai/sdk@1.18.14` 与 `pdfjs-dist@4.10.38`。
- 前端不引入 React、Vue、打包器、CSS 框架或图标库；本工具以稳定和赛时可修复为第一目标。
- opencode 固定监听 `127.0.0.1:4096`；工具站监听 `0.0.0.0:5178` 并强制认证。
- 工具站不得自动修改参赛论文、支撑材料或官方提交客户端状态。
- Word COM 一律只读打开；调用须置于独立子进程，默认 75 秒超时；超时只终止本次调用新建的 WINWORD 进程，不得杀死用户已打开的 Word。
- **Word COM 结果一律通过 UTF-8 无 BOM 临时文件回传，禁止解析 PowerShell stdout**。实测 stdout 会损坏中文（`关键词：优化` 变为 `关键词：优�?`），且设置 `[Console]::OutputEncoding` 无效，损坏发生在管道层。stdout 仅用于诊断与错误码。
- **含中文的 `.ps1` 文件必须存为 UTF-8 带 BOM**，与上一条的输出文件恰好相反。PowerShell 5.1 对无 BOM 文件按 GBK 解码，中文注释末尾字符会吞掉紧随的换行符，把下一行代码并入注释，造成 `ParserError: UnexpectedToken`。实测现象：`# 注释。` 与其下一行的 `if (...) {` 被合并为一行，导致整个 if 块结构断裂。写完脚本必须用以下方式验证语法，不能只靠肉眼：

```powershell
$errs = $null
[System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$null, [ref]$errs)
$errs   # 必须为空
```
- **docx 检查采用「COM 导出 PDF + 复用 PDF 规则路径」**，而非为 docx 单写一套几何判断。理由：C05 页脚居中与 C14 页边距都依赖文字几何坐标，两套并行实现会分叉，导致同一篇论文以 PDF 与 docx 提交得到不同结论。`ComputeStatistics(2)` 的页数与导出 PDF 的 `numPages` 必须一致，不一致则报 `unavailable` 而不是给出可能错误的数值。单次导出实测约 6.6 秒。
- RAR 只报告格式与大小，不解析内部文件；完整检查要求使用 ZIP。
- 所有联网工具权限设为 `ask`；红名单允许用户强制放行，但放行或拒绝都必须写入日志。
- AI 采纳、人工修改与核验说明必须由人填写，不允许 AI 自动生成；非语言润色条目缺失核验说明时禁止导出详情 PDF。
- `data/`、`config.json`、论文、支撑材料、密码、密钥不得提交到 git。
- 每项检查必须至少有一个“应当失败”的测试夹具。
- **扫描版 / 图像化 PDF 必须先判 `hasTextLayer`，再执行任何文本类规则**。实测真实样本（某 11 页官方通知 PDF）为纯扫描件，`inspectPdf` 提取结果只有页间换行符。若不先判定，C01/C04/C09-C13 等全部文本规则会把「检测不到」误报成「内容缺失」，一次体检产生十余条假失败。无文本层时这些规则一律返回 `unavailable` 并提示「PDF 无文本层，请用可复制文字的版本重新导出」。

---

## File Map

```text
国赛建模工具站/
├─ package.json                         版本、脚本、两项生产依赖
├─ README.md                            启动、三机访问、赛前检查说明
├─ opencode.jsonc                       项目级联网权限与 MCP 默认策略
├─ scripts/
│  ├─ start.ps1                         校验环境并启动 opencode + 工具站
│  ├─ inspect-word.ps1                  Word 排版检查与 PDF 导出
│  └─ export-ai-report.ps1              HTML → Word → PDF
├─ .opencode/
│  ├─ agents/{modeler,coder,reviewer}.md
│  └─ commands/{decompose,select-model,abstract,sensitivity,appendix,compliance,review}.md
├─ src/
│  ├─ server.ts                         进程入口、服务装配、优雅关闭
│  ├─ config.ts                         环境变量与本地配置加载
│  ├─ domain/types.ts                   跨模块稳定类型
│  ├─ http/{router,auth,body,static}.ts HTTP 基础设施
│  ├─ staging/upload-store.ts            唯一提交暂存区
│  ├─ storage/json-store.ts             原子 JSON 读写
│  ├─ documents/{file-type,zip,docx,pdf,word-com}.ts
│  ├─ compliance/{rules,engine,routes}.ts
│  ├─ identity/{scanner,exif,routes}.ts
│  ├─ md5/{registry,routes}.ts
│  ├─ opencode/{client,events,network-policy,ai-log,routes}.ts
│  └─ report/{ai-usage,word-export,routes}.ts
├─ public/{index.html,styles.css,app.js}
└─ tests/
   ├─ helpers/{http,zip-fixture,pdf-fixture,docx-fixture}.ts
   ├─ foundation.test.ts
   ├─ documents.test.ts
   ├─ word-com.integration.test.ts
   ├─ compliance.test.ts
   ├─ identity.test.ts
   ├─ md5.test.ts
   ├─ opencode-config.test.ts
   ├─ network-policy.test.ts
   ├─ ai-log.test.ts
   ├─ ai-report.test.ts
   ├─ frontend-contract.test.ts
   └─ end-to-end.test.ts
```

---

### Task 1: Runtime Foundation, Authentication, and Atomic Storage

**Files:**
- Create: `package.json`
- Create: `src/domain/types.ts`
- Create: `src/config.ts`
- Create: `src/http/router.ts`
- Create: `src/http/auth.ts`
- Create: `src/http/body.ts`
- Create: `src/http/static.ts`
- Create: `src/storage/json-store.ts`
- Create: `src/server.ts`
- Create: `public/index.html`
- Create: `public/styles.css`
- Create: `public/app.js`
- Test: `tests/foundation.test.ts`

**Interfaces:**
- Produces: `loadConfig(env): AppConfig`
- Produces: `createRouter(): Router`
- Produces: `createBasicAuth(password): Handler`
- Produces: `readBody(req, maxBytes): Promise<Buffer>`
- Produces: `JsonStore<T>.read(): Promise<T>` and `JsonStore<T>.write(value): Promise<void>`
- Produces: `startServer(options): Promise<{ url: string; close(): Promise<void> }>`

- [ ] **Step 1: Define exact scripts and dependencies**

```json
{
  "name": "cumcm-gatekeeper",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "engines": { "node": ">=24.18.1" },
  "scripts": {
    "start": "node src/server.ts",
    "test": "node --test \"tests/**/*.test.ts\"",
    "check": "node --check public/app.js"
  },
  "dependencies": {
    "@opencode-ai/sdk": "1.18.14",
    "pdfjs-dist": "4.10.38"
  }
}
```

`version` 字段必填：Step 2 的健康检查测试断言 `version: "0.1.0"`，服务器从 `package.json` 读取该值。`"type": "module"` 亦必填，否则 Node 对每个 `.ts` 文件打印 `MODULE_TYPELESS_PACKAGE_JSON` 警告。

- [ ] **Step 2: Write failing foundation tests**

```ts
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonStore } from "../src/storage/json-store.ts";
import { startServer } from "../src/server.ts";

test("health requires authentication and returns version", async () => {
  const server = await startServer({ host: "127.0.0.1", port: 0, password: "secret", dataDir: await mkdtemp(join(tmpdir(), "gate-")) });
  const denied = await fetch(`${server.url}/api/health`);
  assert.equal(denied.status, 401);
  const allowed = await fetch(`${server.url}/api/health`, { headers: { authorization: `Basic ${Buffer.from("opencode:secret").toString("base64")}` } });
  assert.deepEqual(await allowed.json(), { ok: true, version: "0.1.0" });
  await server.close();
});

test("JsonStore replaces files atomically", async () => {
  const dir = await mkdtemp(join(tmpdir(), "store-"));
  const store = new JsonStore(join(dir, "value.json"), { count: 0 });
  await store.write({ count: 2 });
  assert.deepEqual(await store.read(), { count: 2 });
  assert.equal((await readFile(join(dir, "value.json"), "utf8")).includes("\"count\": 2"), true);
});
```

- [ ] **Step 3: Run tests and observe missing-module failures**

Run: `npm install && npm test`
Expected: FAIL resolving `src/storage/json-store.ts` and `src/server.ts`.

- [ ] **Step 4: Implement the minimum server and stores**

Implement `JsonStore.write()` as `writeFile(temp) → rename(temp, final)` in the same directory. Implement exact-path routing and static serving with path traversal rejection. `TOOLSTATION_PASSWORD` must be non-empty outside tests; `OPENCODE_SERVER_URL` defaults to `http://127.0.0.1:4096`.

```ts
export type AppConfig = {
  host: string;
  port: number;
  password: string;
  dataDir: string;
  opencodeUrl: string;
};

export type Handler = (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => Promise<void> | void;
```

- [ ] **Step 5: Run all foundation checks**

Run: `npm test && npm run check`
Expected: 2 tests PASS; `public/app.js` syntax check exits 0.

- [ ] **Step 6: Commit foundation**

```powershell
git add package.json package-lock.json src public tests/foundation.test.ts
git commit -m "feat: add authenticated tool station foundation"
```

---

### Task 2: ZIP, docx, and PDF Readers

**Files:**
- Create: `src/documents/file-type.ts`
- Create: `src/documents/zip.ts`
- Create: `src/documents/docx.ts`
- Create: `src/documents/pdf.ts`
- Modify: `src/domain/types.ts`
- Create: `tests/helpers/zip-fixture.ts`
- Create: `tests/helpers/pdf-fixture.ts`
- Create: `tests/helpers/docx-fixture.ts`
- Test: `tests/documents.test.ts`

**Interfaces:**
- Produces: `detectFileType(data, filename): FileType`
- Produces: `readZip(data): ZipArchive`
- Produces: `inspectDocx(data): Promise<DocumentInspection>`
- Produces: `inspectPdf(data): Promise<DocumentInspection>`

```ts
export type PositionedText = { text: string; page: number; x: number; y: number; width: number; height: number };
export type DocumentInspection = {
  kind: "pdf" | "docx";
  pageCount?: number;
  pages: Array<{ number: number; text: string; items: PositionedText[]; widthMm: number; heightMm: number }>;
  metadata: Record<string, string | undefined>;
  marginsMm?: { top: number; right: number; bottom: number; left: number };
  hasTocField?: boolean;
  rawText: string;
  paragraphs?: string[];
  /** 扫描版 PDF 为 false。文本类规则必须先判此项，否则集体误判。 */
  hasTextLayer: boolean;
  pagesWithoutText?: number[];
};
```

- [ ] **Step 1: Write ZIP fixtures without adding a ZIP dependency**

`tests/helpers/zip-fixture.ts` must produce stored and deflated entries by writing local headers, central-directory records, CRC32, and EOCD. This fixture independently validates the production parser. 夹具须能生成零长度目录条目（名字以 `/` 结尾），用于验证解析器跳过它们。

`tests/helpers/docx-fixture.ts` 必须自行合成 `docProps/core.xml`（`creator`、`lastModifiedBy`）、`word/settings.xml`、`w:sectPr/w:pgMar` 与 TOC 域，因为真实生成器不产出这些部件。同时须提供一个「最小 docx」夹具（仅六个真实文件、无任何可选部件），用于验证读取器在部件缺失时不抛异常。

- [ ] **Step 2: Write failing parser tests**

```ts
test("ZIP reader lists and inflates entries", () => {
  const bytes = makeZip([{ name: "code/main.py", data: Buffer.from("print(1)"), method: 8 }]);
  const zip = readZip(bytes);
  assert.deepEqual(zip.list(), ["code/main.py"]);
  assert.equal(zip.read("code/main.py")?.toString(), "print(1)");
});

test("docx reader extracts text, creator, TOC and margins", async () => {
  const docx = makeDocx({ text: "摘要\n关键词：优化", creator: "张三", lastModifiedBy: "李四", toc: true, marginsTwips: 1440 });
  const result = await inspectDocx(docx);
  assert.match(result.rawText, /关键词/);
  assert.equal(result.metadata.creator, "张三");
  assert.equal(result.hasTocField, true);
  assert.equal(Math.round(result.marginsMm!.top), 25);
});

test("PDF reader returns real page count and positioned footer text", async () => {
  const pdf = makePdf([{ body: "摘要 关键词：优化", footer: "1" }, { body: "问题重述", footer: "2" }]);
  const result = await inspectPdf(pdf);
  assert.equal(result.pageCount, 2);
  assert.match(result.pages[0].text, /摘要/);
  assert.ok(result.pages[0].items.some((item) => item.text === "1" && item.y < 80));
});

test("minimal docx without optional parts does not throw", async () => {
  const docx = makeMinimalDocx({ text: "摘要" });
  const result = await inspectDocx(docx);
  assert.equal(result.metadata.creator, undefined);
  assert.equal(result.hasTocField, false);
  assert.equal(result.marginsMm, undefined);
});

test("ZIP reader skips zero-length directory entries", () => {
  const zip = readZip(makeZip([{ name: "word/", data: Buffer.alloc(0), method: 0 }, { name: "word/document.xml", data: Buffer.from("<w/>"), method: 8 }]));
  assert.deepEqual(zip.list(), ["word/document.xml"]);
});
```

- [ ] **Step 3: Verify failures**

Run: `node --test tests/documents.test.ts`
Expected: FAIL because document readers are absent.

- [ ] **Step 4: Implement the readers**

ZIP supports compression methods `0` and `8`; reject encrypted entries, ZIP64, path traversal names, and uncompressed totals above 100MB. **必须跳过零长度目录条目**：实测真实 docx 含 `_rels/`、`word/`、`word/_rels/` 三个以 `/` 结尾、长度为 0 的条目，不得当作空文件返回给上层。

docx 读取 `word/document.xml`、`word/settings.xml`、`word/footer*.xml`、`docProps/core.xml`、`docProps/app.xml`、`w:sectPr/w:pgMar`。**除 `word/document.xml` 外全部视为可选**：实测常见生成器产出的 docx 仅含 `[Content_Types].xml`、`_rels/.rels`、`word/document.xml`、`word/styles.xml`、`word/numbering.xml`、`word/_rels/document.xml.rels` 六个真实文件，`settings.xml`、`footer*.xml`、`core.xml`、`app.xml` 全部缺失。任一部件缺失时对应字段返回 `undefined`，不得抛异常；`hasTocField` 在无 `settings.xml` 且 `document.xml` 无 TOC 域时为 `false`，而非 `undefined`。

PDF 使用（**CJK 必须显式配置 cmap 与标准字体，且路径必须转 file:// URL**，否则 Windows 上抛 `ERR_UNSUPPORTED_ESM_URL_SCHEME`）：

```ts
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const pdfjsPath = require.resolve("pdfjs-dist/legacy/build/pdf.mjs");
const { getDocument } = await import(pathToFileURL(pdfjsPath).href);
const base = pdfjsPath.replace(/legacy[\\/]build[\\/]pdf\.mjs$/, "");

const task = getDocument({
  data: new Uint8Array(data),
  useSystemFonts: true,
  cMapUrl: pathToFileURL(base + "cmaps/").href,
  cMapPacked: true,
  standardFontDataUrl: pathToFileURL(base + "standard_fonts/").href
});
const pdf = await task.promise;
```

验证基线：对真实国赛通知 PDF 提取得到 708 字符、`\uFFFD` 替换字符数为 0、`info.Author` 为中文姓名。若某份 PDF 的替换字符比例异常升高，说明 cmap 配置失效，应报 `unavailable` 而非交出乱码文本给下游规则。

Preserve per-item transforms so footer and margin checks can use geometry。`item.transform` 形如 `[12,0,0,12,171.14,753.84]`，后两位为基线原点 x/y；页面尺寸取 `page.view`（实测 A4 为 `[0,0,595.32,841.92]`，1mm = 72/25.4 pt）。

- [ ] **Step 5: Run document tests**

Run: `node --test tests/documents.test.ts`
Expected: all parser tests PASS.

- [ ] **Step 6: Commit document readers**

```powershell
git add src/documents src/domain/types.ts tests/helpers tests/documents.test.ts
git commit -m "feat: inspect PDF and docx documents"
```

---

### Task 3: Reliable Word COM Inspection and PDF Export

**Files:**
- Create: `scripts/inspect-word.ps1`
- Create: `src/documents/word-com.ts`
- Test: `tests/word-com.integration.test.ts`

本机已确认前置条件：Word 版本 16.0，`Word.Application` COM 可实例化。因此本任务的测试在此机器上**不允许跳过**。

**Interfaces:**
- Produces: `inspectWordDocument(path, options?): Promise<WordInspection>`
- Produces: `exportWordPdf(path, outputPath, options?): Promise<void>`
- Produces: `inspectDocxViaPdf(path): Promise<{ inspection: DocumentInspection; word: WordInspection }>`

```ts
export type WordInspection = {
  pageCount: number;
  wordCount: number;
  hasToc: boolean;
  marginsMm: { top: number; right: number; bottom: number; left: number };
  paragraphs: Array<{ text: string; page: number }>;
};
```

`inspectDocxViaPdf` 是 docx 进入合规引擎的唯一入口：先 COM 取统计量，再导出 PDF 到临时目录，用 Task 2 的 `inspectPdf` 解析，最后交叉校验 `word.pageCount === inspection.pageCount`。不一致则抛 `WORD_PAGECOUNT_MISMATCH`，由 Task 4 转为 `unavailable` 结论。临时 PDF 用后即删。此设计使 C05/C14 等几何规则只有一套实现，docx 与 PDF 结论天然一致。

- [ ] **Step 1: Write an integration test guarded by Windows and Word availability**

The test creates a minimal docx fixture, invokes the COM adapter, asserts `pageCount >= 1`, then checks no new WINWORD PID remains. Skip only when `process.platform !== "win32"` or the COM probe returns `WORD_NOT_INSTALLED`.

- [ ] **Step 2: Run and verify the adapter is missing**

Run: `node --test tests/word-com.integration.test.ts`
Expected: FAIL resolving `word-com.ts` on this machine; it must not silently skip because Word is installed.

- [ ] **Step 3: Implement the PowerShell script**

**结果必须写入 UTF-8 无 BOM 文件，不能靠 stdout 回传。** 脚本接收输出文件路径参数：

```powershell
$ErrorActionPreference = "Stop"
$word = $null; $doc = $null
try {
  $word = New-Object -ComObject Word.Application
  $word.Visible = $false
  $word.DisplayAlerts = 0
  $doc = $word.Documents.Open($Path, $false, $true)
  $result = [ordered]@{
    pageCount = $doc.ComputeStatistics(2)
    wordCount = $doc.ComputeStatistics(0)
    hasToc = @($doc.TablesOfContents).Count -gt 0
    marginsMm = [ordered]@{
      top    = [math]::Round($doc.PageSetup.TopMargin * 25.4 / 72, 2)
      right  = [math]::Round($doc.PageSetup.RightMargin * 25.4 / 72, 2)
      bottom = [math]::Round($doc.PageSetup.BottomMargin * 25.4 / 72, 2)
      left   = [math]::Round($doc.PageSetup.LeftMargin * 25.4 / 72, 2)
    }
    paragraphs = @($doc.Paragraphs | ForEach-Object {
      @{ text = $_.Range.Text.Trim(); page = $_.Range.Information(3) }
    })
  }
  $json = $result | ConvertTo-Json -Depth 5 -Compress
  [IO.File]::WriteAllText($OutPath, $json, (New-Object System.Text.UTF8Encoding $false))
} finally {
  if ($doc) { $doc.Close($false) }
  if ($word) { $word.Quit() }
}
```

Node 侧读取 `$OutPath` 并 `JSON.parse`，stdout/stderr 只用于诊断与错误码判定。实测对照：同一份文档经 stdout 回传得到 `关键词：优�?算法`，经文件回传得到 `关键词：优化 算法`。

只读打开已实测对文件安全：`Documents.Open(path, $false, $true)` 后即使强杀进程，文档 MD5 不变、无 `~$` 锁文件残留。这是 Task 6 MD5 闸门成立的前提。

PDF export uses format `17`（`wdExportFormatPDF`），实测导出耗时约 6.6 秒，中文完好，导出后经 pdfjs 提取替换字符数为 0。

- [ ] **Step 4: Implement timeout without killing unrelated Word windows**

Before spawning PowerShell, snapshot WINWORD PIDs. On timeout, kill the PowerShell child **and** only those WINWORD PIDs absent from the snapshot. Return typed error code `WORD_TIMEOUT`; never call an unqualified `Stop-Process WINWORD`.

**只杀 PowerShell 子进程不够，已实测。** 杀掉 PowerShell 后 WINWORD 仍存活并继续占用文档（复现：PID 7448 在子进程死亡后依然运行）。必须显式杀新增 PID 集合，实测该组合可完全清理且不留锁文件。

- [ ] **Step 5: Run COM integration twice**

Run: `node --test tests/word-com.integration.test.ts && node --test tests/word-com.integration.test.ts`
Expected: PASS twice; no `WINWORD.EXE` left by either run.

**残留断言必须带宽限期轮询，不能只查一次。** 实测正常成功调用结束后，WINWORD PID 仍会在进程表中残留数秒才消失。断言写成一次性检查会随机失败。应轮询至多 15 秒、每 500ms 一次，直到新增 PID 集合为空。

- [ ] **Step 6: Commit Word integration**

```powershell
git add scripts/inspect-word.ps1 src/documents/word-com.ts tests/word-com.integration.test.ts
git commit -m "feat: inspect docx layout with Word COM"
```

---

### Task 4: Compliance Rule Engine (C01-C15)

**Files:**
- Create: `src/compliance/rules.ts`
- Create: `src/compliance/engine.ts`
- Create: `src/compliance/routes.ts`
- Create: `src/staging/upload-store.ts`
- Modify: `src/domain/types.ts`
- Modify: `src/server.ts`
- Test: `tests/compliance.test.ts`

**Interfaces:**
- Consumes: `DocumentInspection`, optional `WordInspection`, optional `ZipArchive`
- Produces: `runComplianceCheck(input): Promise<ComplianceReport>`
- Produces: `UploadStore.stage(kind, filename, data): Promise<StagedFile>`

```ts
export type FindingStatus = "pass" | "fail" | "manual" | "unavailable";
export type Finding = { id: `C${string}`; status: FindingStatus; title: string; detail: string; location?: string };
export type ComplianceReport = { generatedAt: string; findings: Finding[]; summary: Record<FindingStatus, number> };
```

- [ ] **Step 1: Create a parameterized failing test matrix**

```ts
const cases = [
  { id: "C01", patch: { firstPage: "全国大学生数学建模竞赛承诺书" }, status: "fail" },
  { id: "C02", patch: { abstractEndPage: 2 }, status: "fail" },
  { id: "C03", patch: { bodyStartPage: 2, appendixStartPage: 33 }, status: "fail" },
  { id: "C04", patch: { hasTocField: true }, status: "fail" },
  { id: "C05", patch: { firstFooterNumber: 2, footerAlignment: "right" }, status: "fail" },
  { id: "C06", patch: { paperSize: 20 * 1024 * 1024 + 1 }, status: "fail" },
  { id: "C07", patch: { paperName: "参赛论文.zip" }, status: "fail" },
  { id: "C08", patch: { supportName: "支撑材料.7z" }, status: "fail" },
  { id: "C09", patch: { appendixText: "附录：程序代码" }, status: "manual" },
  { id: "C10", patch: { appendixText: "附录：文件列表" }, status: "manual" },
  { id: "C11", patch: { rawText: "图 1 结果\n图 3 对比" }, status: "fail" },
  { id: "C12", patch: { rawText: "正文无引用\n参考文献\n[1] 某论文" }, status: "fail" },
  { id: "C13", patch: { rawText: "参考文献\n[1] 某论文\nAI 工具使用声明" }, status: "fail" },
  { id: "C14", patch: { marginsMm: { top: 20, right: 25, bottom: 25, left: 25 } }, status: "fail" },
  { id: "C15", patch: { supportEntries: ["代码/main.py", "承诺书.pdf"] }, status: "fail" }
] as const;

for (const item of cases) test(`${item.id} rejects or flags its invalid fixture`, async () => {
  const report = await runComplianceCheck(makeComplianceInput(item.patch));
  assert.equal(report.findings.find((f) => f.id === item.id)?.status, item.status);
});
```

C09/C10 return `manual` with an exact appendix location rather than pretending to prove code completeness.

- [ ] **Step 2: Run tests and verify rule failures**

Run: `node --test tests/compliance.test.ts`
Expected: FAIL because the engine is absent.

- [ ] **Step 3: Implement pure rule functions first**

Each rule has signature:

```ts
export type ComplianceContext = { paper: DocumentInspection; word?: WordInspection; paperSize: number; support?: ZipArchive; supportSize?: number };
export type ComplianceRule = (ctx: ComplianceContext) => Finding;
```

C03 determines body pages from abstract page 1 to the first top-level “附录” heading; if the appendix boundary is ambiguous, return `manual` with calculated upper/lower bounds.

C14 分两种证据强度，不得混为一谈：
- docx 经 `w:sectPr/w:pgMar` 可**直接证明**配置页边距，是硬结论（实测 Word 默认 25.4mm，恰在 25mm 阈值边缘，四舍五入必须保留两位小数再比较，否则 25.4 与 25.0 的差异会被吞掉）。
- PDF 只能**估算**：若定位文字侵入 25mm 边界内则 `fail`；否则返回 `manual`，说明渲染内容无法证明配置页边距（正文缩进可能掩盖过窄的页边距）。

由于 docx 走 Task 3 的 `inspectDocxViaPdf`，C14 在 docx 上应优先采用 `WordInspection.marginsMm` 的硬结论，仅在 COM 不可用时退回 PDF 估算。

- [ ] **Step 4: Add binary upload endpoint**

`PUT /api/staging/paper?filename=论文.pdf` and `PUT /api/staging/support?filename=支撑材料.zip` accept raw binary bodies and return opaque IDs. `UploadStore` writes to `data/submission/paper.<ext>` and `data/submission/support.<ext>` via temp-file rename, preserving only one current pair. `POST /api/compliance/check` accepts those IDs. Enforce 25MB request limit.

The staging pair is not a disposable upload: it is the **only pair allowed into the final gate**. README must instruct the first listed student to select these exact staged files in the official client. This is how Task 6 can monitor the same bytes that will actually be submitted.

- [ ] **Step 5: Run all compliance tests**

Run: `node --test tests/compliance.test.ts`
Expected: every C01-C15 invalid fixture produces `fail` or documented `manual`; valid fixture has no failures.

- [ ] **Step 6: Commit compliance engine**

```powershell
git add src/compliance src/domain/types.ts src/server.ts tests/compliance.test.ts
git commit -m "feat: add 2026 CUMCM compliance checks"
```

---

### Task 5: Identity and Metadata Leak Scanner

**Files:**
- Create: `src/identity/exif.ts`
- Create: `src/identity/scanner.ts`
- Create: `src/identity/routes.ts`
- Modify: `src/config.ts`
- Modify: `src/server.ts`
- Test: `tests/identity.test.ts`

**Interfaces:**
- Produces: `scanIdentity(input, blacklist): Promise<IdentityFinding[]>`
- Produces: `readExif(buffer): Record<string, string | number>`

```ts
export type IdentityFinding = {
  severity: "error" | "warning";
  source: string;
  location: string;
  rule: "blacklist" | "absolute-path" | "metadata" | "personal-id" | "forbidden-file";
  preview: string;
};
```

- [ ] **Step 1: Write failing leak tests**

```ts
const leaks = [
  ["docx creator", makeDocx({ creator: "张三" }), "metadata"],
  ["xlsx modifier", makeXlsx({ lastModifiedBy: "李四" }), "metadata"],
  ["pdf author", makePdfWithMetadata({ Author: "王五" }), "metadata"],
  ["jpeg artist", makeJpegExif({ Artist: "ZhangSan", GPSLatitude: 30.1 }), "metadata"],
  ["windows path", Buffer.from("C:\\\\Users\\\\ZhangSan\\\\model.py"), "absolute-path"],
  ["unix path", Buffer.from("/home/lisi/code.py"), "absolute-path"],
  ["school blacklist", Buffer.from("某某大学"), "blacklist"],
  ["archive filename", makeZip([{ name: "某大学-张三/main.py", data: "" }]), "blacklist"],
  ["student id", Buffer.from("2026123456"), "personal-id"],
  ["phone", Buffer.from("13800138000"), "personal-id"],
  ["commitment", makeZip([{ name: "承诺书.pdf", data: "" }]), "forbidden-file"]
] as const;
```

Each row is passed through `scanIdentity`; assert the expected rule appears with source and location.

- [ ] **Step 2: Verify failures**

Run: `node --test tests/identity.test.ts`
Expected: FAIL resolving identity modules.

- [ ] **Step 3: Implement scanners with redacted previews**

Never echo full phone numbers or student IDs into reports. Use preview like `138****8000`. Normalize Unicode and case before blacklist matching. Do not execute, import, or eval source files inside archives.

- [ ] **Step 4: Add config validation**

Local `config.json` schema:

```json
{
  "identityBlacklist": ["某某大学", "张三", "zhangsan", "2026123456"],
  "network": { "greenDomains": [], "redDomains": [] }
}
```

Startup warns if blacklist is empty; it does not refuse to start.

- [ ] **Step 5: Run identity tests**

Run: `node --test tests/identity.test.ts`
Expected: all ten leak classes detected with source and location; previews redacted.

- [ ] **Step 6: Commit scanner**

```powershell
git add src/identity src/config.ts src/server.ts tests/identity.test.ts
git commit -m "feat: scan submissions for identity leaks"
```

---

### Task 6: MD5 Registry, Deadline Clock, and Invalidations

**Files:**
- Create: `src/md5/registry.ts`
- Create: `src/md5/routes.ts`
- Modify: `src/server.ts`
- Test: `tests/md5.test.ts`

**Interfaces:**
- Produces: `Md5Registry.register(path, actor): Promise<Md5Record>`
- Produces: `Md5Registry.revalidateAll(): Promise<Md5Record[]>`
- Produces: `getDeadlineState(now): DeadlineState`

```ts
export type Md5Record = { path: string; actor: string; md5: string; size: number; mtimeMs: number; registeredAt: string; valid: boolean; invalidReason?: string };
export const MD5_DEADLINE = "2026-09-13T20:00:00+08:00";
export const FILE_DEADLINE = "2026-09-14T14:00:00+08:00";
```

- [ ] **Step 1: Write failing hash and invalidation tests**

```ts
test("registration persists and any byte change invalidates MD5", async () => {
  const file = join(dir, "submission", "paper.pdf");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, "abc");
  const first = new Md5Registry(join(dir, "md5-registry.json"));
  const record = await first.register(file, "队员1");
  assert.equal(record.md5, "900150983cd24fb0d6963f7d28e17f72");
  await writeFile(file, "abcd");
  assert.equal((await first.revalidateAll())[0].invalidReason, "file_changed");
  const afterRestart = new Md5Registry(join(dir, "md5-registry.json"));
  assert.equal((await afterRestart.revalidateAll())[0].valid, false);
});
```

Registry routes accept staged-file IDs only, not arbitrary host paths. Both paper and support records must point under the configured `data/submission` directory.

- [ ] **Step 2: Run and verify failure**

Run: `node --test tests/md5.test.ts`
Expected: FAIL because registry is absent.

- [ ] **Step 3: Implement registry and routes**

Routes: `POST /api/md5/register`, `GET /api/md5`, `POST /api/md5/revalidate`, `GET /api/deadlines`. Revalidate on startup and every 5 seconds; use `unref()` so timer does not prevent shutdown.

- [ ] **Step 4: Verify deadline timezone behavior**

Tests must pass under both `TZ=UTC` and default Windows timezone because dates include explicit `+08:00` offsets.

Run: `$env:TZ='UTC'; node --test tests/md5.test.ts; Remove-Item Env:TZ`
Expected: PASS.

- [ ] **Step 5: Commit MD5 gate**

```powershell
git add src/md5 src/server.ts tests/md5.test.ts
git commit -m "feat: track submission MD5 deadlines"
```

---

### Task 7: OpenCode Agents and Mathematical Modeling Commands

**Files:**
- Create: `opencode.jsonc`
- Create: `.opencode/agents/modeler.md`
- Create: `.opencode/agents/coder.md`
- Create: `.opencode/agents/reviewer.md`
- Create: `.opencode/commands/decompose.md`
- Create: `.opencode/commands/select-model.md`
- Create: `.opencode/commands/abstract.md`
- Create: `.opencode/commands/sensitivity.md`
- Create: `.opencode/commands/appendix.md`
- Create: `.opencode/commands/compliance.md`
- Create: `.opencode/commands/review.md`
- Test: `tests/opencode-config.test.ts`

**Interfaces:**
- Produces opencode agents `modeler`, `coder`, `reviewer`
- Produces commands exposed in UI by filename

- [ ] **Step 1: Write config contract tests**

Assert all seven command files exist, all three agents declare `description`, modeler/reviewer deny `edit`, every agent sets `webfetch: ask` and `websearch: ask`, and project config sets `exa_*`, `github_*`, `context7_*`, `webfetch`, and `websearch` to `ask`.

- [ ] **Step 2: Run and verify missing files**

Run: `node --test tests/opencode-config.test.ts`
Expected: FAIL listing missing agents and commands.

- [ ] **Step 3: Write agents with exact responsibility boundaries**

Modeler prompt ends with:

```markdown
Never present one model as unquestionably correct. Return at least two candidates with assumptions, applicability boundaries, data requirements, validation plan, and the human decision still required. Do not edit files.
```

Reviewer prompt evaluates exactly: 假设合理性、建模创造性、结果正确性、表述清晰性, and never edits. Coder is restricted to the configured workspace and asks before bash/edit.

- [ ] **Step 4: Write command templates**

Each command must declare `description` and an explicit output schema. `/abstract` must reject vague result phrases such as “结果较好” and require numeric result + unit for each completed question. `/sensitivity` must require base value, perturbation range, metric, and stability conclusion.

- [ ] **Step 5: Run config tests and inspect opencode discovery**

Run: `node --test tests/opencode-config.test.ts; opencode agent list`
Expected: tests PASS; opencode lists the three project agents.

- [ ] **Step 6: Commit workflow configuration**

```powershell
git add opencode.jsonc .opencode tests/opencode-config.test.ts
git commit -m "feat: add mathematical modeling AI workflows"
```

---

### Task 8: OpenCode Gateway, Event Stream, and Complete AI Log

**Files:**
- Create: `src/opencode/client.ts`
- Create: `src/opencode/events.ts`
- Create: `src/opencode/ai-log.ts`
- Create: `src/opencode/routes.ts`
- Modify: `src/server.ts`
- Test: `tests/ai-log.test.ts`

**Interfaces:**
- Produces: `OpenCodeGateway.createSession(title): Promise<SessionRef>`
- Produces: `OpenCodeGateway.prompt(sessionId, request): Promise<void>`
- Produces: `OpenCodeGateway.abort(sessionId): Promise<void>`
- Produces: `OpenCodeGateway.subscribe(listener): () => void`
- Produces: `AiLogStore.ingest(sessionId): Promise<void>`

- [ ] **Step 1: Write tests against a fake opencode HTTP server**

Fake endpoints return sessions, model provider information, messages containing text and tool parts, and an SSE event. Assert the gateway never exposes provider credentials, preserves exact provider/model IDs, and deduplicates messages by message ID + part ID.

- [ ] **Step 2: Run and verify missing gateway**

Run: `node --test tests/ai-log.test.ts`
Expected: FAIL resolving gateway modules.

- [ ] **Step 3: Implement SDK client and server-side routes**

Routes:

```text
GET    /api/chat/models
GET    /api/chat/sessions
POST   /api/chat/sessions
GET    /api/chat/sessions/:id/messages
POST   /api/chat/sessions/:id/messages
POST   /api/chat/sessions/:id/commands/:command
POST   /api/chat/sessions/:id/abort
GET    /api/chat/events                 SSE
POST   /api/chat/permissions/:id        permission answer
```

Use SDK server-side; browser never receives the opencode password. Event reconnect uses `Last-Event-ID`; if history was missed, client refetches session messages.

- [ ] **Step 4: Persist complete logs**

Log provider, model ID, timestamp, user text, assistant text, tool calls, tool results, permission decisions, and workflow stage. Store raw message parts as well as normalized fields so future exporters do not lose evidence.

- [ ] **Step 5: Run AI gateway tests**

Run: `node --test tests/ai-log.test.ts`
Expected: all fake-server cases PASS; no duplicate log entries after repeated ingest.

- [ ] **Step 6: Commit gateway**

```powershell
git add src/opencode src/server.ts tests/ai-log.test.ts
git commit -m "feat: add opencode chat gateway and AI logs"
```

---

### Task 9: Permission-Based Network Classification and Source Tracking

**Files:**
- Create: `src/opencode/network-policy.ts`
- Modify: `src/opencode/events.ts`
- Modify: `src/opencode/routes.ts`
- Modify: `src/config.ts`
- Test: `tests/network-policy.test.ts`

**Interfaces:**
- Produces: `classifyPermission(request, policy): NetworkDecision`
- Produces: `extractUrls(value): URL[]`
- Produces: `recordSource(trace): Promise<void>`

```ts
export type NetworkLevel = "green" | "red" | "yellow" | "not-network";
export type NetworkDecision = { level: NetworkLevel; domain?: string; reason: string; requiresUser: boolean };
```

- [ ] **Step 1: Write classification tests**

Cases: `https://www.stats.gov.cn/sj/` green; `https://blog.csdn.net/user/article/details/123` red; `https://github.com/example/model` red; `https://example.org/data` yellow; `github_search_code` red by tool name; `exa_web_search_exa` yellow because only a query exists; bash `curl https://www.zhihu.com/question/1` red; local file read not-network.

- [ ] **Step 2: Verify failures**

Run: `node --test tests/network-policy.test.ts`
Expected: FAIL resolving classifier.

- [ ] **Step 3: Implement permission-event adapter**

All network tools remain `ask`. Direct URL permissions may auto-answer `once` only for green domains. Red and yellow create a browser prompt; user chooses `once` or `reject`. Do not expose an “always allow red domain” control. Record both choices.

- [ ] **Step 4: Implement post-result source scan**

Search results do not expose domains before execution. After result ingestion, extract all URLs, classify them, show red-source warning, and append records to `data/url-trace.json` with session/message/tool IDs. This is detection and citation support, not a claim of pre-execution blocking.

- [ ] **Step 5: Add startup self-check**

Call opencode tool-list endpoint for active model. If a tool name looks network-capable (`web`, `search`, `fetch`, `http`, `github`, `exa`, `browser`) but no permission rule covers it, show a red startup warning. Do not silently mark competition mode safe.

- [ ] **Step 6: Run policy tests and commit**

Run: `node --test tests/network-policy.test.ts`
Expected: all direct, search, MCP, bash, and non-network cases PASS.

```powershell
git add src/opencode src/config.ts tests/network-policy.test.ts
git commit -m "feat: classify and log network tool permissions"
```

---

### Task 10: Human Review Workflow and AI Usage PDF Export

**Files:**
- Create: `src/report/ai-usage.ts`
- Create: `src/report/word-export.ts`
- Create: `src/report/routes.ts`
- Create: `scripts/export-ai-report.ps1`
- Modify: `src/server.ts`
- Test: `tests/ai-report.test.ts`

**Interfaces:**
- Produces: `validateAiReviews(entries, reviews): ReviewValidation`
- Produces: `renderAiUsageHtml(entries, reviews): string`
- Produces: `renderDeclaration(usage): string`
- Produces: `exportAiUsagePdf(html, outputPath): Promise<void>`

- [ ] **Step 1: Write failing validation and rendering tests**

```ts
test("adopted modeling output requires human verification", () => {
  const result = validateAiReviews([entry({ stage: "建模" })], [review({ decision: "adopted", verification: "" })]);
  assert.deepEqual(result.missingVerification, ["entry-1"]);
});

test("language polishing may omit verification and renders all four sections", () => {
  const entries = [entry({ stage: "语言润色", model: "openai/gpt-5.3-codex" })];
  const html = renderAiUsageHtml(entries, [review({ decision: "modified", verification: "" })]);
  for (const title of ["工具名称、版本或型号", "具体使用目的和环节", "主要提示方式与使用过程", "采纳、人工修改和核验"]) assert.match(html, new RegExp(title));
});
```

Also assert the declaration exactly matches the 2026 wording and is labelled “插入参考文献之前”.

- [ ] **Step 2: Verify failures**

Run: `node --test tests/ai-report.test.ts`
Expected: FAIL because report modules do not exist.

- [ ] **Step 3: Implement human review API**

```ts
export type AiReview = {
  entryId: string;
  decision: "adopted" | "modified" | "rejected";
  verification: string;
  reviewer: string;
  reviewedAt: string;
};
```

Server rejects attempts to set `verification` from the AI gateway route; only authenticated `/api/ai-reviews` requests may write it.

- [ ] **Step 4: Implement HTML → PDF through Word COM**

Write UTF-8 HTML to a temp directory, open it read-only in a dedicated Word COM instance, export format 17, and clean temp files. Use the same PID snapshot + timeout strategy as Task 3. If Word is unavailable, return `WORD_NOT_INSTALLED` and offer printable HTML; do not claim PDF export succeeded.

- [ ] **Step 5: Run report tests and manual PDF open test**

Run: `node --test tests/ai-report.test.ts`
Expected: unit tests PASS.

Manual: export a two-entry report, open `AI 工具使用详情.pdf`, verify Chinese glyphs, four required sections, filename, and no identity blacklist hit.

- [ ] **Step 6: Commit report export**

```powershell
git add src/report scripts/export-ai-report.ps1 src/server.ts tests/ai-report.test.ts
git commit -m "feat: export reviewed AI usage details"
```

---

### Task 11: Five-View Browser Interface

**Files:**
- Modify: `public/index.html`
- Modify: `public/styles.css`
- Modify: `public/app.js`
- Test: `tests/frontend-contract.test.ts`

**Interfaces:**
- Consumes all `/api/*` routes from Tasks 1-10
- Produces five views: Overview, Chat, Compliance, AI Log, Submission

- [ ] **Step 1: Write static contract tests**

Assert the HTML contains one navigation landmark, five view roots, one live status region, one network permission dialog, and file inputs with accessible labels. Assert every icon-only button has `aria-label` and `title`.

- [ ] **Step 2: Run and verify current placeholder fails**

Run: `node --test tests/frontend-contract.test.ts`
Expected: FAIL for missing five views.

- [ ] **Step 3: Build stable operational layout**

Desktop: 224px sidebar + flexible work surface. Mobile: top bar + bottom tabs. No marketing hero, no decorative cards, no gradients, no nested cards. Use 6px radius maximum. Status colors use neutral/green/amber/red with text labels so color is not the only signal.

- [ ] **Step 4: Implement each workflow**

- Overview: two deadlines, four gate statuses, network safety status, recent alerts.
- Chat: session list, model/agent selectors, workflow buttons, streamed messages, abort, permission dialog.
- Compliance: paper/support upload, report grouped by pass/fail/manual/unavailable, exact locations.
- AI Log: filters by stage/model/decision, mandatory review editor, disabled export with missing-count explanation.
- Submission: MD5 registration, invalidation status, source-trace list, final checklist.

- [ ] **Step 5: Add resilient browser behavior**

SSE reconnect with exponential delays capped at 10 seconds; all mutations show pending/error/success states; long paths and model names wrap; buttons keep stable dimensions; no text overlaps at 375x667 and 1440x900.

- [ ] **Step 6: Run frontend checks**

Run: `npm run check; node --test tests/frontend-contract.test.ts`
Expected: syntax and contract tests PASS.

- [ ] **Step 7: Manual viewport verification**

Open at 1440x900 and 375x667. Verify all five views, network dialog, long filename wrapping, chat streaming, and no horizontal page overflow. Save screenshots under `data/manual-checks/` (gitignored).

- [ ] **Step 8: Commit interface**

```powershell
git add public tests/frontend-contract.test.ts
git commit -m "feat: add five-view competition dashboard"
```

---

### Task 12: Startup Script, End-to-End Gate, and Operator Documentation

**Files:**
- Create: `scripts/start.ps1`
- Create: `README.md`
- Create: `config.example.json`
- Test: `tests/end-to-end.test.ts`
- Modify: `.gitignore`

**Interfaces:**
- Produces one operator command: `powershell -ExecutionPolicy Bypass -File scripts/start.ps1`

- [ ] **Step 1: Write an end-to-end test using fake opencode**

Start fake opencode + real tool server, authenticate, create session, log one AI exchange, answer one red network permission, submit a compliant PDF and ZIP, register MD5, fill human review, export report HTML, and assert final gate returns `ready: true`. Then mutate the paper and assert `ready: false` with `md5_invalid`.

- [ ] **Step 2: Run and verify the incomplete stack fails**

Run: `node --test tests/end-to-end.test.ts`
Expected: FAIL until every API is wired.

- [ ] **Step 3: Implement startup preflight**

`start.ps1` checks Node `>=24.18.1`, opencode `1.18.14`, dependency install, Word COM availability, passwords, ports 4096/5178, project config, network-tool permission coverage, and writable `data/`. It starts opencode on `127.0.0.1:4096`, waits for `/global/health`, then starts the tool server. It prints local and LAN URLs but never prints passwords.

- [ ] **Step 4: Write operator documentation**

README sections: first-time install, one-command start, A/B/C machine access, password setup, Word/PDF behavior, ZIP recommendation, network soft-warning semantics, 2026 AI report workflow, MD5 deadline procedure, backup/restore of `data/`, and shutdown. Explicitly state that the tool does not submit to the official client.

- [ ] **Step 5: Run the complete verification suite**

Run:

```powershell
npm ci
npm test
npm run check
git status --short
```

Expected: all tests PASS; JS syntax check exits 0; only intended documentation or screenshot files remain untracked (screenshots must be under ignored `data/`).

- [ ] **Step 6: Real three-client smoke test**

Start on A, open from A/B/C browsers, create messages simultaneously, confirm all see the same sessions and AI logs, trigger one permission warning from B, confirm the decision appears on A and C, then close cleanly and verify no WINWORD or opencode child process remains.

- [ ] **Step 7: Commit the release-ready operator layer**

```powershell
git add scripts/start.ps1 README.md config.example.json .gitignore tests/end-to-end.test.ts
git commit -m "feat: complete local CUMCM gatekeeper workflow"
```

---

## Final Acceptance Checklist

- [ ] PDF and docx both produce usable compliance reports; docx page count uses real Word layout.
- [ ] Each C01-C15 rule has at least one failing fixture.
- [ ] Identity scanner catches metadata, absolute paths, archive names, and configured blacklists.
- [ ] MD5 invalidates after any file change and survives server restart.
- [ ] All three opencode agents and seven commands are discoverable.
- [ ] Every network-capable tool is either covered by permission policy or reported unsafe at startup.
- [ ] Red-list access is warning + explicit force-allow, never silent allow, and every decision is logged.
- [ ] AI report export is blocked until required human verification is filled.
- [ ] Export filename is exactly `AI 工具使用详情.pdf`; declaration is marked for insertion before references.
- [ ] A/B/C clients share sessions and logs through one authenticated instance.
- [ ] No paper, support archive, identity blacklist, secret, or `data/` artifact is tracked by git.
- [ ] Full `npm test` and `npm run check` pass from a clean install.
