import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const COMMANDS = ["decompose", "select-model", "abstract", "sensitivity", "appendix", "compliance", "review"];
const AGENTS = ["modeler", "coder", "reviewer"];

/** 联网工具权限键。全部必须为 ask，理由见 opencode.jsonc 内注释。 */
const NETWORK_TOOLS = ["webfetch", "websearch", "exa_*", "github_*", "context7_*"];

/**
 * modeler 提示词必须以此段结尾。原文照抄，不允许改写。
 * 依据 AI 使用规定第 2 条：核心建模与分析须由参赛队主导。
 */
const MODELER_TAIL =
  "Never present one model as unquestionably correct. Return at least two candidates with assumptions, applicability boundaries, data requirements, validation plan, and the human decision still required. Do not edit files.";

const REVIEW_DIMENSIONS = ["假设合理性", "建模创造性", "结果正确性", "表述清晰性"];

type Frontmatter = { data: Record<string, unknown>; body: string };

async function readMarkdown(relativePath: string): Promise<Frontmatter> {
  const raw = await readFile(join(PROJECT_ROOT, relativePath), "utf8");
  return parseFrontmatter(raw);
}

/**
 * 极简 YAML frontmatter 解析。只支持本项目实际使用的形态：
 * 标量、单层嵌套映射。刻意不引入 YAML 依赖 —— 生产依赖锁定为两个。
 */
function parseFrontmatter(raw: string): Frontmatter {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (match === null) return { data: {}, body: raw };

  const data: Record<string, unknown> = {};
  const stack: Array<{ indent: number; container: Record<string, unknown> }> = [{ indent: -1, container: data }];

  for (const line of (match[1] ?? "").split(/\r?\n/)) {
    if (line.trim() === "" || line.trim().startsWith("#")) continue;

    const indent = line.length - line.trimStart().length;
    const separator = line.indexOf(":");
    if (separator === -1) continue;

    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();

    while (stack.length > 1 && indent <= stack[stack.length - 1]!.indent) stack.pop();
    const parent = stack[stack.length - 1]!.container;

    if (value === "") {
      const child: Record<string, unknown> = {};
      parent[key] = child;
      stack.push({ indent, container: child });
    } else {
      parent[stripQuotes(key)] = stripQuotes(value);
    }
  }

  return { data, body: match[2] ?? "" };
}

function stripQuotes(value: string): string {
  return value.replace(/^["'](.*)["']$/, "$1");
}

/**
 * 剥离 JSONC 注释。必须逐字符扫描并跟踪字符串状态，
 * 否则会把 "https://opencode.ai/config.json" 里的 // 当成注释起点而破坏配置。
 */
function stripJsonComments(input: string): string {
  let output = "";
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index]!;
    const next = input[index + 1];

    if (inLineComment) {
      if (char === "\n") {
        inLineComment = false;
        output += char;
      }
      continue;
    }

    if (inBlockComment) {
      if (char === "*" && next === "/") {
        inBlockComment = false;
        index += 1;
      }
      continue;
    }

    if (inString) {
      output += char;
      if (char === "\\") {
        output += next ?? "";
        index += 1;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
      output += char;
      continue;
    }
    if (char === "/" && next === "/") {
      inLineComment = true;
      index += 1;
      continue;
    }
    if (char === "/" && next === "*") {
      inBlockComment = true;
      index += 1;
      continue;
    }

    output += char;
  }

  // 去掉尾随逗号：schema 声明 allowTrailingCommas，但 JSON.parse 不接受。
  return output.replace(/,(\s*[}\]])/g, "$1");
}

async function readProjectConfig(): Promise<Record<string, unknown>> {
  const raw = await readFile(join(PROJECT_ROOT, "opencode.jsonc"), "utf8");
  return JSON.parse(stripJsonComments(raw)) as Record<string, unknown>;
}

for (const name of COMMANDS) {
  test(`命令 ${name} 存在且声明了 description`, async () => {
    const command = await readMarkdown(`.opencode/commands/${name}.md`);
    assert.equal(typeof command.data.description, "string", `${name}.md 缺少 description`);
    assert.ok((command.data.description as string).length > 0);
    assert.ok(command.body.trim().length > 0, `${name}.md 模板内容为空`);
  });
}

for (const name of AGENTS) {
  test(`agent ${name} 存在且声明了 description`, async () => {
    const agent = await readMarkdown(`.opencode/agents/${name}.md`);
    assert.equal(typeof agent.data.description, "string", `${name}.md 缺少 description`);
    assert.ok((agent.data.description as string).length > 0);
  });

  test(`agent ${name} 的联网权限为 ask`, async () => {
    const agent = await readMarkdown(`.opencode/agents/${name}.md`);
    const permission = agent.data.permission as Record<string, unknown> | undefined;
    assert.ok(permission !== undefined, `${name}.md 缺少 permission`);
    assert.equal(permission.webfetch, "ask", `${name} 的 webfetch 应为 ask`);
    assert.equal(permission.websearch, "ask", `${name} 的 websearch 应为 ask`);
  });
}

test("modeler 与 reviewer 禁止编辑文件", async () => {
  for (const name of ["modeler", "reviewer"]) {
    const agent = await readMarkdown(`.opencode/agents/${name}.md`);
    const permission = agent.data.permission as Record<string, unknown>;
    assert.equal(permission.edit, "deny", `${name} 必须禁止 edit`);
  }
});

test("modeler 提示词以指定的多方案要求结尾", async () => {
  const agent = await readMarkdown(".opencode/agents/modeler.md");
  assert.ok(
    agent.body.trimEnd().endsWith(MODELER_TAIL),
    "modeler 提示词必须以指定英文段落原文结尾，不得改写",
  );
});

test("reviewer 恰好包含四项评阅维度", async () => {
  const agent = await readMarkdown(".opencode/agents/reviewer.md");
  for (const dimension of REVIEW_DIMENSIONS) {
    assert.match(agent.body, new RegExp(dimension), `reviewer 缺少维度：${dimension}`);
  }

  // 防止混入第五项维度冲淡评审重点。
  for (const extra of ["文献综述", "创新性不足", "工作量"]) {
    assert.doesNotMatch(agent.body, new RegExp(`##\\s*${extra}`));
  }
});

test("coder 的 bash 与 edit 都需要询问", async () => {
  const agent = await readMarkdown(".opencode/agents/coder.md");
  const permission = agent.data.permission as Record<string, unknown>;
  assert.equal(permission.edit, "ask");

  const bash = permission.bash;
  const bashValue = typeof bash === "string" ? bash : (bash as Record<string, string>)["*"];
  assert.equal(bashValue, "ask", "coder 的 bash 必须为 ask");
});

test("项目配置把全部联网工具设为 ask", async () => {
  const config = await readProjectConfig();
  const permission = config.permission as Record<string, unknown> | undefined;
  assert.ok(permission !== undefined, "opencode.jsonc 缺少 permission");

  for (const tool of NETWORK_TOOLS) {
    assert.equal(permission[tool], "ask", `${tool} 必须为 ask（既不能 allow 也不能 deny）`);
  }
});

test("项目配置声明 schema 且 JSONC 注释不破坏解析", async () => {
  const raw = await readFile(join(PROJECT_ROOT, "opencode.jsonc"), "utf8");
  assert.match(raw, /\/\//, "配置应含注释说明每条权限的理由");

  const config = await readProjectConfig();
  assert.equal(config.$schema, "https://opencode.ai/config.json");
});

test("abstract 命令拒绝空泛的结果表述", async () => {
  const command = await readMarkdown(".opencode/commands/abstract.md");
  assert.match(command.body, /结果较好|效果显著/, "必须列出被禁止的空泛表述");
  assert.match(command.body, /单位/, "必须要求数值带单位");
});

test("sensitivity 命令要求四项要素齐全", async () => {
  const command = await readMarkdown(".opencode/commands/sensitivity.md");
  for (const element of ["基准值", "扰动范围", "评价指标", "稳健性"]) {
    assert.match(command.body, new RegExp(element), `sensitivity 缺少要素：${element}`);
  }
});

test("全部命令都要求给出待确认的假设而非直接给答案", async () => {
  // 依据 AI 使用规定第 2 条：核心建模与分析须由参赛队主导。
  for (const name of COMMANDS) {
    const command = await readMarkdown(`.opencode/commands/${name}.md`);
    assert.match(
      command.body,
      /待.*确认|需.*确认|人工确认|由你确认|待你决定/,
      `${name} 未要求标出待人工确认的部分`,
    );
  }
});
