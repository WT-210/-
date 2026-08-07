import test from "node:test";
import assert from "node:assert/strict";

import { runComplianceCheck } from "../src/compliance/engine.ts";
import { RULE_IDS } from "../src/compliance/rules.ts";
import type { FindingStatus } from "../src/domain/types.ts";
import { makeComplianceInput, type CompliancePatch } from "./helpers/compliance-fixture.ts";

/**
 * C01-C15 规则矩阵。
 *
 * 每条规则至少一个「应当失败」的夹具。只测通过路径的检查器等于没有检查器：
 * 一个永远返回 pass 的实现能让全部正向测试通过，却在赛前放过取消评奖资格
 * 级的问题。
 *
 * 部分规则期望 manual 而非 fail —— 静态检查无法证明的事情不许假装能证明。
 */
const cases: Array<{ id: string; reason: string; patch: CompliancePatch; status: FindingStatus }> = [
  {
    id: "C01",
    reason: "首页误留承诺书（格式规范第十条：电子版不含承诺书与编号页）",
    patch: { firstPage: "全国大学生数学建模竞赛承诺书\n我们完全明白……" },
    status: "fail",
  },
  {
    id: "C01",
    reason: "首页误留编号专用页",
    patch: { firstPage: "全国统一编号专用页\n赛区评阅编号：" },
    status: "fail",
  },
  {
    id: "C02",
    reason: "摘要超过一页（格式规范第三条）",
    patch: { abstractEndPage: 2 },
    status: "fail",
  },
  {
    id: "C03",
    reason: "正文超 30 页（格式规范第四条）",
    patch: { bodyStartPage: 2, appendixStartPage: 33 },
    status: "fail",
  },
  {
    id: "C04",
    reason: "误留目录域（格式规范第四条：不要目录）",
    patch: { hasTocField: true },
    status: "fail",
  },
  {
    id: "C04",
    reason: "误留目录标题文本",
    patch: { rawText: "摘要\n目录\n1 问题重述 ....... 1\n2 模型假设 ....... 3\n参考文献" },
    status: "fail",
  },
  {
    id: "C05",
    reason: "页码未自摘要页起编 1 且不在页脚中部（格式规范第三条）",
    patch: { firstFooterNumber: 2, footerAlignment: "right" },
    status: "fail",
  },
  {
    id: "C06",
    reason: "论文超 20MB（格式规范第十条）",
    patch: { paperSize: 20 * 1024 * 1024 + 1 },
    status: "fail",
  },
  {
    id: "C07",
    reason: "论文被压缩（格式规范第十条：不要压缩）",
    patch: { paperName: "参赛论文.zip" },
    status: "fail",
  },
  {
    id: "C08",
    reason: "支撑材料格式非 ZIP/RAR（格式规范第十一条）",
    patch: { supportName: "支撑材料.7z" },
    status: "fail",
  },
  {
    id: "C08",
    reason: "支撑材料超 20MB",
    patch: { supportSize: 20 * 1024 * 1024 + 1 },
    status: "fail",
  },
  {
    id: "C09",
    reason: "附录缺支撑材料文件列表（格式规范第五条）",
    patch: { appendixText: "附录\n附录 A 源程序\nimport numpy" },
    status: "fail",
  },
  {
    id: "C09",
    reason: "附录含文件列表，但完整性需人工确认",
    patch: {},
    status: "manual",
  },
  {
    id: "C10",
    reason: "附录无源程序且未声明无程序（格式规范第五条）",
    patch: { appendixText: "附录\n附录 A 支撑材料文件列表\ncode/main.py" },
    status: "fail",
  },
  {
    id: "C10",
    reason: "附录有代码特征，但能否运行需人工确认",
    patch: {},
    status: "manual",
  },
  {
    id: "C11",
    reason: "图编号跳号",
    patch: { rawText: "摘要\n图 1 结果\n图 3 对比\n参考文献\n[1] 某论文" },
    status: "fail",
  },
  {
    id: "C12",
    reason: "参考文献未在正文标注（格式规范第七条）",
    patch: { rawText: "摘要\n正文无引用\n参考文献\n[1] 某论文" },
    status: "fail",
  },
  {
    id: "C13",
    reason: "AI 声明位于参考文献之后（2026 版要求之前，2025 版为之后）",
    patch: { rawText: "摘要\n正文[1]\n参考文献\n[1] 某论文\nAI 工具使用声明\n本队使用了 AI 工具" },
    status: "fail",
  },
  {
    id: "C14",
    reason: "页边距不足 2.5cm（格式规范第一条）",
    patch: { marginsMm: { top: 20, right: 25.4, bottom: 25.4, left: 25.4 } },
    status: "fail",
  },
  {
    id: "C15",
    reason: "支撑材料误放承诺书（格式规范第十一条）",
    patch: { supportEntries: ["代码/main.py", "承诺书.pdf"] },
    status: "fail",
  },
  {
    id: "C15",
    reason: "支撑材料误放编号专用页",
    patch: { supportEntries: ["代码/main.py", "编号专用页.pdf"] },
    status: "fail",
  },
];

for (const item of cases) {
  test(`${item.id} 对无效夹具返回 ${item.status}：${item.reason}`, async () => {
    const report = await runComplianceCheck(makeComplianceInput(item.patch));
    const finding = report.findings.find((entry) => entry.id === item.id);

    assert.ok(finding !== undefined, `报告中缺少 ${item.id}`);
    assert.equal(
      finding.status,
      item.status,
      `${item.id} 期望 ${item.status}，实际 ${finding.status}。detail=${finding.detail}`,
    );

    // fail 与 manual 都必须给出定位，否则人无法核查。
    if (item.status === "fail" || item.status === "manual") {
      assert.ok(
        finding.location !== undefined && finding.location.length > 0,
        `${item.id} 状态为 ${item.status} 时必须给出定位信息`,
      );
    }
  });
}

test("合规夹具不产生任何 fail", async () => {
  const report = await runComplianceCheck(makeComplianceInput());
  const failures = report.findings.filter((finding) => finding.status === "fail");

  assert.deepEqual(
    failures.map((finding) => `${finding.id}: ${finding.detail}`),
    [],
    "完全合规的论文不应有任何失败项",
  );
});

test("报告覆盖全部 15 条规则且编号唯一", async () => {
  const report = await runComplianceCheck(makeComplianceInput());
  const ids = report.findings.map((finding) => finding.id);

  assert.deepEqual([...ids].sort(), [...RULE_IDS].sort());
  assert.equal(new Set(ids).size, ids.length, "规则编号不得重复");
});

test("摘要统计各状态数量且总和等于规则数", async () => {
  const report = await runComplianceCheck(makeComplianceInput());
  const total = report.summary.pass + report.summary.fail + report.summary.manual + report.summary.unavailable;

  assert.equal(total, report.findings.length);
  assert.equal(total, RULE_IDS.length);
  assert.match(report.generatedAt, /^\d{4}-\d{2}-\d{2}T/);
});

test("扫描版 PDF 让文本类规则返回 unavailable 而非 fail", async () => {
  // 实测真实样本：某 11 页官方通知 PDF 为纯扫描件。若按 fail 处理，
  // 一次体检会产生十余条假失败，把人的注意力从真问题上引开。
  const report = await runComplianceCheck(makeComplianceInput({ hasTextLayer: false }));

  for (const id of ["C01", "C04", "C09", "C10", "C11", "C12", "C13"]) {
    const finding = report.findings.find((entry) => entry.id === id);
    assert.equal(finding?.status, "unavailable", `${id} 在无文本层时应为 unavailable`);
    assert.match(finding!.detail, /文本层/);
  }

  // 不依赖文本的规则仍应给出结论。
  assert.equal(report.findings.find((entry) => entry.id === "C06")?.status, "pass");
  assert.equal(report.findings.find((entry) => entry.id === "C07")?.status, "pass");
});

test("缺少支撑材料时相关规则为 unavailable，不误判为通过", async () => {
  const input = makeComplianceInput();
  const report = await runComplianceCheck({ ...input, support: undefined, supportName: undefined, supportSize: undefined });

  for (const id of ["C08", "C15"]) {
    assert.equal(report.findings.find((entry) => entry.id === id)?.status, "unavailable");
  }
});

test("RAR 支撑材料只报格式与大小，内部检查为 unavailable", async () => {
  // RAR 无法解析内部文件名，C15 因此不可用。必须明说，不能假装通过。
  const input = makeComplianceInput();
  const report = await runComplianceCheck({
    ...input,
    support: undefined,
    supportName: "支撑材料.rar",
    supportSize: 5 * 1024 * 1024,
  });

  assert.equal(report.findings.find((entry) => entry.id === "C08")?.status, "pass");

  const c15 = report.findings.find((entry) => entry.id === "C15");
  assert.equal(c15?.status, "unavailable");
  assert.match(c15!.detail, /RAR|ZIP/);
});

test("附录边界无法判定时 C03 返回 manual 并给出页数上下界", async () => {
  const input = makeComplianceInput();
  const report = await runComplianceCheck({ ...input, appendixStartPage: undefined });

  const c03 = report.findings.find((entry) => entry.id === "C03");
  assert.equal(c03?.status, "manual");
  assert.match(c03!.detail, /\d+/, "必须给出可核查的页数范围");
});

test("docx 的页边距采用 Word 硬结论而非 PDF 估算", async () => {
  // Word 默认 25.4mm 恰在 25mm 阈值边缘，必须按两位小数比较。
  const passing = await runComplianceCheck(
    makeComplianceInput({ marginsMm: { top: 25.4, right: 25.4, bottom: 25.4, left: 25.4 } }),
  );
  assert.equal(passing.findings.find((entry) => entry.id === "C14")?.status, "pass");

  const failing = await runComplianceCheck(
    makeComplianceInput({ marginsMm: { top: 24.9, right: 25.4, bottom: 25.4, left: 25.4 } }),
  );
  assert.equal(failing.findings.find((entry) => entry.id === "C14")?.status, "fail");
});

test("无页边距信息时 C14 依据几何估算，侵入边界才判失败", async () => {
  const input = makeComplianceInput();
  const withoutMargins = { ...input, paper: { ...input.paper, marginsMm: undefined } };

  // 正文起点在 25.4mm，未侵入边界，无法证明配置值 → manual。
  const estimated = await runComplianceCheck(withoutMargins);
  const finding = estimated.findings.find((entry) => entry.id === "C14");
  assert.equal(finding?.status, "manual");
  assert.match(finding!.detail, /估算|无法证明/);
});

test("声明无程序时 C10 通过", async () => {
  const report = await runComplianceCheck(
    makeComplianceInput({
      appendixText: "附录\n附录 A 支撑材料文件列表\ndata/input.csv\n本论文没有用到程序",
    }),
  );
  assert.equal(report.findings.find((entry) => entry.id === "C10")?.status, "pass");
});

test("未使用 AI 时的声明模板同样被接受", async () => {
  const report = await runComplianceCheck(
    makeComplianceInput({
      rawText: [
        "摘要",
        "正文引用了文献[1]。",
        "AI 工具使用声明",
        "本参赛队在完成本论文的过程中未使用任何 AI 工具。",
        "参考文献",
        "[1] 某论文",
      ].join("\n"),
    }),
  );
  assert.equal(report.findings.find((entry) => entry.id === "C13")?.status, "pass");
});

test("表编号跳号与图编号跳号都被检出", async () => {
  const report = await runComplianceCheck(
    makeComplianceInput({ rawText: "摘要\n表 1 参数\n表 4 结果\n参考文献\n[1] 某论文" }),
  );
  const c11 = report.findings.find((entry) => entry.id === "C11");
  assert.equal(c11?.status, "fail");
  assert.match(c11!.detail, /表/);
});

test("正文提到「参考文献之前」不会被当成章节标题", async () => {
  // 实测缺陷：真实文本里「在参考文献之前设置 AI 工具使用声明」这类句子
  // 曾被裸关键词搜索当作章节标题，使 C13 用错锚点得出相反结论。
  // 真实论文的附录说明几乎必然出现这句话。
  const report = await runComplianceCheck(
    makeComplianceInput({
      rawText: [
        "摘要",
        "本文引用了文献[1]。",
        "按规定应在参考文献之前设置 AI 工具使用声明，本文遵循该要求。",
        "AI 工具使用声明",
        "本参赛队使用了 AI 工具用于语言润色。",
        "参考文献",
        "[1] 某论文",
      ].join("\n"),
    }),
  );

  const c13 = report.findings.find((entry) => entry.id === "C13");
  assert.equal(c13?.status, "pass", `期望 pass，实际 ${c13?.status}：${c13?.detail}`);
});

test("成句叙述中的「参考文献」不会被 C12 误认为章节", async () => {
  const report = await runComplianceCheck(
    makeComplianceInput({
      rawText: ["摘要", "本文将在参考文献中列出所有引用的网上资料。", "正文未引用任何编号文献。"].join("\n"),
    }),
  );

  const c12 = report.findings.find((entry) => entry.id === "C12");
  assert.equal(c12?.status, "manual");
  assert.match(c12!.detail, /未找到参考文献章节标题/);
});

test("扫描版 PDF 的 C14 措辞指向正确的排查方向", async () => {
  // 实测缺陷：曾报「无页面几何信息」，但扫描版 PDF 是有页面几何的，
  // 只是没有文字项。措辞错误会让人去查错误的地方。
  const input = makeComplianceInput({ hasTextLayer: false });
  const stripped = {
    ...input,
    paper: {
      ...input.paper,
      marginsMm: undefined,
      pages: input.paper.pages.map((page) => ({ ...page, items: [] })),
    },
  };

  const report = await runComplianceCheck(stripped);
  const c14 = report.findings.find((entry) => entry.id === "C14");

  assert.equal(c14?.status, "unavailable");
  assert.match(c14!.detail, /扫描版|图像化/);
  assert.doesNotMatch(c14!.detail, /无页面几何信息/);
});
