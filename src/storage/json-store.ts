import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/**
 * 原子 JSON 存储。
 *
 * 写入策略为「写临时文件 → rename 覆盖」。rename 在同一文件系统内是原子操作，
 * 因此任何时刻读到的文件要么是旧的完整内容，要么是新的完整内容，不会读到半截
 * JSON。这一点对 MD5 登记表和 AI 日志是硬要求：赛前最后一小时断电或强制关机
 * 时，损坏的登记表意味着无法证明提交文件的哈希。
 *
 * 临时文件必须与目标文件同目录 —— 跨盘 rename 不是原子操作，会退化为复制。
 *
 * 写入串行化：并发 write 会各自创建独立临时文件，但 rename 顺序不确定。
 * 用 promise 链把写入排队，保证最后一次 write 的内容最终留在盘上。
 */
export class JsonStore<T> {
  private readonly filePath: string;
  private readonly defaultValue: T;
  private queue: Promise<void>;
  private counter: number;

  constructor(filePath: string, defaultValue: T) {
    this.filePath = filePath;
    this.defaultValue = defaultValue;
    this.queue = Promise.resolve();
    this.counter = 0;
  }

  /**
   * 读取当前值。文件不存在时返回默认值。
   *
   * 内容损坏时同样返回默认值，但**不删除、不覆盖**损坏文件：那是唯一的现场
   * 证据，赛时需要人工判断丢了什么。静默重写会销毁证据。
   */
  async read(): Promise<T> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if (isNotFound(error)) return structuredClone(this.defaultValue);
      throw error;
    }

    try {
      return JSON.parse(raw) as T;
    } catch {
      return structuredClone(this.defaultValue);
    }
  }

  /** 原子写入。缩进 2 空格，保证赛时可直接用编辑器读改。 */
  async write(value: T): Promise<void> {
    const run = this.queue.then(() => this.writeNow(value));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async writeNow(value: T): Promise<void> {
    const directory = dirname(this.filePath);
    await mkdir(directory, { recursive: true });

    this.counter += 1;
    const tempPath = join(directory, `.${process.pid}.${this.counter}.tmp`);

    await writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await rename(tempPath, this.filePath);
  }
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: string }).code === "ENOENT";
}
