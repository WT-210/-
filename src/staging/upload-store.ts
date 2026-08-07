import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { detectFileType, type FileType } from "../documents/file-type.ts";

/**
 * 唯一提交暂存区。
 *
 * 这不是一个可丢弃的上传缓存，而是**唯一允许进入最终提交的那一对文件**。
 *
 * 原因：浏览器上传只能拿到副本，工具站无法监控队员本机上原文件的后续改动。
 * 若体检、泄露扫描、MD5 登记分别针对不同的字节，MD5 闸门就毫无意义 ——
 * 报名须知二.2.1 规定文件被打开保存（含自动保存）MD5 即变，必须重新上传。
 *
 * 因此设计为：服务器侧只保留一对文件，全部检查都针对这同一对字节执行，
 * 最终官方客户端也必须选择宿主机暂存区里的这两个文件。README 须写明这点。
 *
 * 写入用临时文件 + 同目录 rename，保证并发上传不会产生半截文件；新版本落地
 * 后旧 MD5 登记立即失效（由 Task 6 的 registry 监控 mtime 与大小实现）。
 */

export type StagedKind = "paper" | "support";

export type StagedFile = {
  /** 不透明 ID，供 API 引用，不暴露主机路径。 */
  id: string;
  kind: StagedKind;
  /** 上传时的原始文件名，保留用于「论文是否被压缩」等按名检查。 */
  filename: string;
  path: string;
  size: number;
  md5: string;
  fileType: FileType;
  stagedAt: string;
  mtimeMs: number;
};

/** 请求体上限 25MB：论文与支撑材料各限 20MB，留出编码开销。 */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

const ALLOWED_EXTENSIONS: Record<StagedKind, string[]> = {
  paper: [".pdf", ".docx", ".doc"],
  support: [".zip", ".rar"],
};

export class UploadStore {
  private readonly directory: string;
  private readonly index: Map<StagedKind, StagedFile>;

  constructor(dataDir: string) {
    this.directory = join(dataDir, "submission");
    this.index = new Map();
  }

  /** 从磁盘恢复暂存状态。服务器重启后必须调用，否则会丢失已上传的文件引用。 */
  async restore(): Promise<void> {
    await mkdir(this.directory, { recursive: true });

    let entries: string[];
    try {
      entries = await readdir(this.directory);
    } catch {
      return;
    }

    for (const name of entries) {
      const kind: StagedKind | undefined = name.startsWith("paper.")
        ? "paper"
        : name.startsWith("support.")
          ? "support"
          : undefined;
      if (kind === undefined) continue;
      if (name.endsWith(".meta.json")) continue;

      const path = join(this.directory, name);
      const metaPath = `${path}.meta.json`;

      try {
        const info = await stat(path);
        const data = await readFile(path);
        // 原始文件名存在旁路 meta 文件里：暂存文件名被规范化为 paper.<ext>，
        // 但「论文是否被压缩」等检查需要用户上传时的真实文件名。
        const filename = await readOriginalName(metaPath, name);

        this.index.set(kind, {
          id: `${kind}-${info.mtimeMs}`,
          kind,
          filename,
          path,
          size: info.size,
          md5: createHash("md5").update(data).digest("hex"),
          fileType: detectFileType(data, filename),
          stagedAt: new Date(info.mtimeMs).toISOString(),
          mtimeMs: info.mtimeMs,
        });
      } catch {
        // 单个文件损坏不阻断恢复流程。
      }
    }
  }

  /**
   * 暂存一份文件，替换同类型的旧文件。
   *
   * 替换而非累积：唯一暂存区的语义要求任何时刻只有一对候选文件，否则
   * 「体检的是哪一份、登记 MD5 的是哪一份」会变成赛前的致命歧义。
   */
  async stage(kind: StagedKind, filename: string, data: Buffer): Promise<StagedFile> {
    if (data.length === 0) throw new Error("上传内容为空");
    if (data.length > MAX_UPLOAD_BYTES) {
      throw new Error(`上传超过 ${Math.floor(MAX_UPLOAD_BYTES / 1024 / 1024)}MB 上限`);
    }

    const safeName = sanitizeFilename(filename);
    const extension = extractExtension(safeName);
    if (!ALLOWED_EXTENSIONS[kind].includes(extension)) {
      throw new Error(`${kind === "paper" ? "论文" : "支撑材料"}不支持的扩展名 ${extension}，允许：${ALLOWED_EXTENSIONS[kind].join("、")}`);
    }

    await mkdir(this.directory, { recursive: true });

    // 清掉同类型的旧文件，避免 paper.pdf 与 paper.docx 同时存在。
    await this.clear(kind);

    const target = join(this.directory, `${kind}${extension}`);
    const temporary = join(this.directory, `.${kind}.${process.pid}.${Date.now()}.tmp`);

    await writeFile(temporary, data);
    await rename(temporary, target);
    await writeFile(`${target}.meta.json`, JSON.stringify({ filename: safeName }, null, 2), "utf8");

    const info = await stat(target);
    const staged: StagedFile = {
      id: `${kind}-${info.mtimeMs}`,
      kind,
      filename: safeName,
      path: target,
      size: data.length,
      md5: createHash("md5").update(data).digest("hex"),
      fileType: detectFileType(data, safeName),
      stagedAt: new Date(info.mtimeMs).toISOString(),
      mtimeMs: info.mtimeMs,
    };

    this.index.set(kind, staged);
    return staged;
  }

  get(kind: StagedKind): StagedFile | undefined {
    return this.index.get(kind);
  }

  /** 按 ID 查找。API 只接受 ID，不接受任意主机路径。 */
  find(id: string): StagedFile | undefined {
    for (const staged of this.index.values()) {
      if (staged.id === id) return staged;
    }
    return undefined;
  }

  list(): StagedFile[] {
    return [...this.index.values()];
  }

  async read(kind: StagedKind): Promise<Buffer | undefined> {
    const staged = this.index.get(kind);
    if (staged === undefined) return undefined;
    return await readFile(staged.path);
  }

  async clear(kind: StagedKind): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(this.directory);
    } catch {
      this.index.delete(kind);
      return;
    }

    for (const name of entries) {
      if (name === kind || name.startsWith(`${kind}.`)) {
        await rm(join(this.directory, name), { force: true });
      }
    }
    this.index.delete(kind);
  }
}

async function readOriginalName(metaPath: string, fallback: string): Promise<string> {
  try {
    const raw = await readFile(metaPath, "utf8");
    const parsed = JSON.parse(raw) as { filename?: string };
    return parsed.filename ?? fallback;
  } catch {
    return fallback;
  }
}

/**
 * 清理上传文件名。
 *
 * 只取基名并去掉控制字符。文件名会进入报告与身份扫描，但绝不用于拼接
 * 磁盘路径 —— 落盘名一律规范化为 paper.<ext> / support.<ext>。
 */
function sanitizeFilename(filename: string): string {
  const base = filename.split(/[/\\]/).pop() ?? filename;
  const cleaned = base.replaceAll(/[\u0000-\u001f\u007f]/g, "").trim();
  if (cleaned === "" || cleaned === "." || cleaned === "..") {
    throw new Error("非法文件名");
  }
  return cleaned;
}

function extractExtension(filename: string): string {
  const index = filename.lastIndexOf(".");
  return index === -1 ? "" : filename.slice(index).toLowerCase();
}
