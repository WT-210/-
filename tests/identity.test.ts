import test from "node:test";
import assert from "node:assert/strict";

import { scanIdentity, type IdentityFinding } from "../src/identity/scanner.ts";
import { readExif } from "../src/identity/exif.ts";
import { makeZip } from "./helpers/zip-fixture.ts";
import { makeDocx, makeXlsx } from "./helpers/docx-fixture.ts";
import { makePdfWithMetadata } from "./helpers/pdf-fixture.ts";
import { makeJpegExif } from "./helpers/jpeg-fixture.ts";

/**
 * 身份泄露扫描。
 *
 * 这是整个工具站投入产出比最高的部分：违反格式规范第六条与第十一条、
 * 报名须知特别提醒的后果是可能取消评奖资格，而人工核对代码注释里的绝对
 * 路径、docx 文档属性、图片 EXIF 几乎不可能做全。
 */

const BLACKLIST = ["某某大学", "张三", "zhangsan", "2026123456"];

function findRule(findings: IdentityFinding[], rule: IdentityFinding["rule"]): IdentityFinding | undefined {
  return findings.find((finding) => finding.rule === rule);
}

const leaks = [
  {
    name: "docx 作者属性",
    input: { filename: "论文.docx", data: makeDocx({ text: "摘要", creator: "张三" }) },
    rule: "metadata" as const,
  },
  {
    name: "docx 最后修改者",
    input: { filename: "论文.docx", data: makeDocx({ text: "摘要", lastModifiedBy: "李四" }) },
    rule: "metadata" as const,
  },
  {
    name: "xlsx 最后修改者",
    input: { filename: "数据.xlsx", data: makeXlsx({ lastModifiedBy: "李四" }) },
    rule: "metadata" as const,
  },  {
    name: "PDF 作者",
    input: { filename: "论文.pdf", data: makePdfWithMetadata({ Author: "王五" }) },
    rule: "metadata" as const,
  },
  {
    name: "JPEG 作者与 GPS",
    input: { filename: "图1.jpg", data: makeJpegExif({ Artist: "ZhangSan", GPSLatitude: 30.12 }) },
    rule: "metadata" as const,
  },
  {
    name: "Windows 绝对路径",
    input: { filename: "main.py", data: Buffer.from("data = open('C:\\\\Users\\\\ZhangSan\\\\model.csv')") },
    rule: "absolute-path" as const,
  },
  {
    name: "Unix 绝对路径",
    input: { filename: "run.sh", data: Buffer.from("python /home/lisi/code.py") },
    rule: "absolute-path" as const,
  },
  {
    name: "macOS 绝对路径",
    input: { filename: "run.sh", data: Buffer.from("cd /Users/wangwu/project") },
    rule: "absolute-path" as const,
  },
  {
    name: "正文命中校名黑名单",
    input: { filename: "论文.txt", data: Buffer.from("本文由某某大学参赛队完成") },
    rule: "blacklist" as const,
  },
  {
    name: "压缩包文件名含校名",
    input: { filename: "支撑材料.zip", data: makeZip([{ name: "某某大学-张三/main.py", data: "x" }]) },
    rule: "blacklist" as const,
  },
  {
    name: "学号形态",
    input: { filename: "readme.txt", data: Buffer.from("联系人学号 2026123456") },
    rule: "personal-id" as const,
  },
  {
    name: "手机号形态",
    input: { filename: "readme.txt", data: Buffer.from("联系电话 13800138000") },
    rule: "personal-id" as const,
  },
  {
    name: "压缩包误放承诺书",
    input: { filename: "支撑材料.zip", data: makeZip([{ name: "承诺书.pdf", data: "x" }]) },
    rule: "forbidden-file" as const,
  },
];

for (const leak of leaks) {
  test(`检出${leak.name}`, async () => {
    const findings = await scanIdentity(leak.input, BLACKLIST);
    const finding = findRule(findings, leak.rule);

    assert.ok(finding !== undefined, `未检出 ${leak.rule}，实际结果：${JSON.stringify(findings.map((f) => f.rule))}`);
    assert.ok(finding.source.length > 0, "必须给出来源");
    assert.ok(finding.location.length > 0, "必须给出位置");
  });
}

test("干净的输入不产生任何命中", async () => {
  const findings = await scanIdentity(
    { filename: "main.py", data: Buffer.from("import numpy as np\ndata = open('./data/input.csv')\n") },
    BLACKLIST,
  );
  assert.deepEqual(findings, []);
});

test("手机号与学号在预览中被脱敏", async () => {
  // 报告本身会被传阅、截图、存档。若把完整手机号与学号写进报告，
  // 工具就从「防泄露」变成了「制造新的泄露载体」。
  const phone = await scanIdentity({ filename: "a.txt", data: Buffer.from("13800138000") }, []);
  const phoneFinding = findRule(phone, "personal-id");
  assert.match(phoneFinding!.preview, /138\*{4}8000/);
  assert.doesNotMatch(JSON.stringify(phone), /13800138000/);

  const student = await scanIdentity({ filename: "a.txt", data: Buffer.from("2026123456") }, []);
  const studentFinding = findRule(student, "personal-id");
  assert.doesNotMatch(JSON.stringify(student), /2026123456/);
  assert.match(studentFinding!.preview, /\*/);
});

test("黑名单命中的预览不回显完整姓名之外的上下文", async () => {
  const findings = await scanIdentity(
    { filename: "论文.txt", data: Buffer.from("指导教师张三，学生李四，来自某某大学") },
    BLACKLIST,
  );
  const finding = findRule(findings, "blacklist");
  assert.ok(finding !== undefined);
  // 预览需要足够定位，但不应整段抄录。
  assert.ok(finding.preview.length <= 60, `预览过长：${finding.preview}`);
});

test("黑名单匹配忽略大小写并归一化 Unicode", async () => {
  const upper = await scanIdentity({ filename: "a.txt", data: Buffer.from("ZHANGSAN") }, ["zhangsan"]);
  assert.ok(findRule(upper, "blacklist") !== undefined, "大小写不同应命中");

  // 全角字符与半角在视觉上难以区分，攻击面相同，须归一化后比较。
  const fullWidth = await scanIdentity({ filename: "a.txt", data: Buffer.from("ｚｈａｎｇｓａｎ") }, ["zhangsan"]);
  assert.ok(findRule(fullWidth, "blacklist") !== undefined, "全角字符应命中");
});

test("空黑名单时仍执行其余规则", async () => {
  // 用户可能忘记填黑名单。此时绝对路径、EXIF、学号等规则必须照常工作，
  // 否则会给出「未发现问题」的错误安全感。
  const findings = await scanIdentity(
    { filename: "main.py", data: Buffer.from("path = 'C:\\\\Users\\\\SomeName\\\\x.csv'") },
    [],
  );
  assert.ok(findRule(findings, "absolute-path") !== undefined);
});

test("递归扫描压缩包内的文件内容", async () => {
  const archive = makeZip([
    { name: "code/main.py", data: "# 作者：张三\nimport numpy" },
    { name: "code/util.py", data: "PATH = '/home/lisi/data'" },
  ]);

  const findings = await scanIdentity({ filename: "支撑材料.zip", data: archive }, BLACKLIST);

  assert.ok(findRule(findings, "blacklist") !== undefined, "应检出包内内容的黑名单命中");
  assert.ok(findRule(findings, "absolute-path") !== undefined, "应检出包内代码的绝对路径");

  // 位置必须指到包内具体文件，否则人无法定位。
  const blacklistFinding = findRule(findings, "blacklist");
  assert.match(blacklistFinding!.location, /main\.py/);
});

test("扫描压缩包内嵌图片的 EXIF", async () => {
  const archive = makeZip([{ name: "figures/图1.jpg", data: makeJpegExif({ Artist: "ZhangSan" }) }]);
  const findings = await scanIdentity({ filename: "支撑材料.zip", data: archive }, BLACKLIST);

  const finding = findRule(findings, "metadata");
  assert.ok(finding !== undefined, "应检出包内图片的 EXIF 泄露");
  assert.match(finding.location, /图1\.jpg/);
});

test("不执行、不导入压缩包内的源文件", async () => {
  // 扫描器只读字节。若实现走了 import 或 eval，恶意压缩包就能在宿主机执行代码。
  const archive = makeZip([
    { name: "evil.js", data: "process.exit(1); // 若被执行，测试进程会死" },
    { name: "evil.py", data: "import os; os.system('calc')" },
  ]);

  const findings = await scanIdentity({ filename: "支撑材料.zip", data: archive }, []);
  assert.ok(Array.isArray(findings), "扫描应正常返回，且宿主进程存活");
});

test("加密压缩包报告为无法扫描而非无问题", async () => {
  // 静默把加密包当成干净的，是最危险的失败模式。
  const { makeEncryptedZip } = await import("./helpers/zip-fixture.ts");
  const findings = await scanIdentity(
    { filename: "支撑材料.zip", data: makeEncryptedZip("secret.py", "content") },
    BLACKLIST,
  );

  const finding = findings.find((item) => item.severity === "warning" && /加密|无法/.test(item.preview));
  assert.ok(finding !== undefined, `应给出无法扫描的警告，实际：${JSON.stringify(findings)}`);
});

test("EXIF 解析器读取作者、软件与 GPS", () => {
  const jpeg = makeJpegExif({
    Artist: "ZhangSan",
    Software: "Adobe Photoshop",
    Make: "Canon",
    Model: "EOS R5",
    GPSLatitude: 30.5,
    GPSLongitude: 114.3,
  });

  const exif = readExif(jpeg);

  assert.equal(exif.Artist, "ZhangSan");
  assert.equal(exif.Software, "Adobe Photoshop");
  assert.equal(exif.Make, "Canon");
  assert.equal(exif.Model, "EOS R5");
  assert.ok(typeof exif.GPSLatitude === "number");
  assert.ok(Math.abs((exif.GPSLatitude as number) - 30.5) < 0.01, `纬度解析错误：${exif.GPSLatitude}`);
  assert.ok(Math.abs((exif.GPSLongitude as number) - 114.3) < 0.01, `经度解析错误：${exif.GPSLongitude}`);
});

test("EXIF 解析器对非 JPEG 与损坏数据返回空而不抛错", () => {
  assert.deepEqual(readExif(Buffer.from("not a jpeg")), {});
  assert.deepEqual(readExif(Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x02])), {});
  assert.deepEqual(readExif(Buffer.alloc(0)), {});
});

test("GPS 存在即为错误级，即使不含姓名", async () => {
  // GPS 坐标能直接定位到学校，危害等同于写出校名。
  const findings = await scanIdentity(
    { filename: "图1.jpg", data: makeJpegExif({ GPSLatitude: 30.5, GPSLongitude: 114.3 }) },
    [],
  );

  const finding = findRule(findings, "metadata");
  assert.equal(finding?.severity, "error");
  assert.match(finding!.preview, /GPS/);
});

test("相机型号单独出现为警告级而非错误级", async () => {
  // 型号本身不直接暴露身份，但属于应清理的元数据，分级要有区别，
  // 否则报告里全是 error，人会失去优先级判断。
  const findings = await scanIdentity({ filename: "图1.jpg", data: makeJpegExif({ Make: "Canon", Model: "EOS R5" }) }, []);
  const finding = findRule(findings, "metadata");

  assert.equal(finding?.severity, "warning");
});

test("按严重程度与来源排序，错误级在前", async () => {
  const archive = makeZip([
    { name: "code/main.py", data: "# path C:\\\\Users\\\\Someone\\\\x" },
    { name: "承诺书.pdf", data: "x" },
    { name: "figures/a.jpg", data: makeJpegExif({ Make: "Canon" }) },
  ]);

  const findings = await scanIdentity({ filename: "支撑材料.zip", data: archive }, []);
  const severities = findings.map((finding) => finding.severity);
  const firstWarning = severities.indexOf("warning");

  if (firstWarning !== -1) {
    assert.equal(severities.slice(firstWarning).includes("error"), false, "错误级必须全部排在警告级之前");
  }
});

test("PDF 的 Creator 是软件名，不按作者判错误级", async () => {
  // 实测缺陷：PDF 的 Creator 是生成软件（Microsoft Word），docx 的 creator
  // 才是作者姓名。若统一按错误级处理，每份 Word 导出的 PDF 都会误报一条
  // 错误级，而它并不泄露身份。误报多了人就不看报告了。
  const findings = await scanIdentity(
    { filename: "论文.pdf", data: makePdfWithMetadata({ Creator: "Microsoft Word", Producer: "Microsoft Word" }) },
    [],
  );

  const metadata = findings.filter((finding) => finding.rule === "metadata");
  assert.ok(metadata.length > 0, "应报告软件标识");
  assert.equal(
    metadata.every((finding) => finding.severity === "warning"),
    true,
    `Creator/Producer 未命中黑名单时应为警告级，实际：${JSON.stringify(metadata.map((f) => [f.preview, f.severity]))}`,
  );
});

test("PDF 的 Creator 命中黑名单时仍为错误级", async () => {
  const findings = await scanIdentity(
    { filename: "论文.pdf", data: makePdfWithMetadata({ Creator: "张三的电脑" }) },
    ["张三"],
  );
  assert.equal(findRule(findings, "metadata")?.severity, "error");
});

test("docx 的 creator 始终按作者判错误级", async () => {
  const findings = await scanIdentity(
    { filename: "论文.docx", data: makeDocx({ text: "摘要", creator: "某人" }) },
    [],
  );
  assert.equal(findRule(findings, "metadata")?.severity, "error");
});

test("扫描版 PDF 必须警告正文未被扫描", async () => {
  // 零命中在无文本层时毫无保证意义：图像里的校名读不到。
  // 不警告等于给出虚假的安全感。
  const { makeScannedPdf } = await import("./helpers/pdf-fixture.ts");
  const findings = await scanIdentity({ filename: "论文.pdf", data: makeScannedPdf(3) }, ["某某大学"]);

  const warning = findings.find((finding) => /无文本层|人工逐页/.test(finding.preview));
  assert.ok(warning !== undefined, `应警告正文未被扫描，实际：${JSON.stringify(findings)}`);
  assert.equal(warning.severity, "warning");
});
