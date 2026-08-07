# CUMCM 工具站执行交接

## 任务

开始执行实施计划，构建三人局网共用的本地数模竞赛工具站。不要修改原始资料目录 `C:\Users\Administrator\Desktop\国赛建模`。

## 工作目录

`C:\Users\Administrator\Desktop\国赛建模工具站`

这是独立 git 仓库。当前已有设计文档和实施计划，尚未开始写业务代码。

## 必读文件

1. `docs/superpowers/specs/2026-08-06-cumcm-gatekeeper-design.md`
2. `docs/superpowers/plans/2026-08-06-cumcm-gatekeeper-implementation.md`

执行时使用 `executing-plans` 或 `subagent-driven-development`，逐任务完成并验证，不要跳过测试。

## 已确认决策

- 论文同时支持 PDF 和 docx；docx 页数通过 Word COM 现场排版计算，不能依赖 `docProps/app.xml`。
- Node.js `24.18.1`，原生 TypeScript，无构建步骤。
- 依赖固定：`@opencode-ai/sdk@1.18.14`、`pdfjs-dist@4.10.38`。
- Python 仅用于参赛队自己的建模代码，不作为工具站运行时依赖。
- A 机运行工具站和 opencode，B/C 机通过局网浏览器访问。
- opencode 只监听 `127.0.0.1:4096`；工具站监听 `0.0.0.0:5178`，必须认证。
- AI 工作流包括：拆题、选模型、写摘要、灵敏度、附录、查合规、审稿。
- 红名单采用“弹窗警告 + 用户可强制放行 + 决定写入日志”，不是硬拦。
- 所有联网工具权限设为 `ask`，工具站通过 opencode permission 事件做分级。
- 直接 URL 可预先分类；搜索查询执行前没有结果 URL，只能先按黄区询问，结果返回后再扫描来源。
- HTTP 反向代理不能拦截 opencode 进程自身的出站流量，不要声称它是透明防火墙。
- 论文和支撑材料必须先放入服务器 `data/submission/` 唯一暂存区；体检、扫描、MD5、最终官方客户端都使用这同一对文件。
- Word COM 超时只允许清理本次新建的 WINWORD PID，不能杀掉用户已有 Word 进程。
- 不自动修改论文，不自动操作官方提交客户端。
- AI 日志的采纳、修改、人工核验字段必须由人填写；未完成时禁止导出 `AI 工具使用详情.pdf`。

## 当前状态

- 原资料目录未修改。
- 设计文档已经审阅，并补充了网络权限边界、唯一暂存区和 Word 进程安全说明。
- 计划已经完成自查，共 12 个任务。
- 先执行 Task 1，严格采用测试先行；每个任务完成后运行计划中列出的验证命令。

## 首个动作

进入工作目录，读取实施计划和设计文档，检查 git 状态；然后开始 Task 1：运行时基础、认证、原子 JSON 存储和最小健康检查接口。
