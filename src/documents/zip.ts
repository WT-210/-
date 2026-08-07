import { inflateRawSync } from "node:zlib";

/**
 * ZIP 中央目录解析器。
 *
 * 只支持竞赛场景需要的最小子集：stored(0) 与 deflate(8)。刻意拒绝而非勉强支持
 * 加密、ZIP64 与非法路径 —— 静默返回错误数据比明确报错危险得多，因为身份泄露
 * 扫描依赖完整的文件名列表，漏掉条目等于漏掉泄露。
 *
 * 参考 APPNOTE.TXT 4.3.12（中央目录）与 4.3.16（EOCD）。
 */

const CENTRAL_SIGNATURE = 0x02014b50;
const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;

/** 解压总量上限。防止 zip bomb 把内存吃光。 */
const MAX_TOTAL_UNCOMPRESSED = 100 * 1024 * 1024;

const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;

/** 通用位标记位 0：条目已加密。 */
const FLAG_ENCRYPTED = 0x0001;

export type ZipEntry = {
  name: string;
  compressedSize: number;
  uncompressedSize: number;
  method: number;
  encrypted: boolean;
  crc32: number;
  localHeaderOffset: number;
};

export class ZipArchive {
  private readonly source: Buffer;
  private readonly entryList: ZipEntry[];

  constructor(source: Buffer, entries: ZipEntry[]) {
    this.source = source;
    this.entryList = entries;
  }

  /** 全部条目名。已排除目录条目。 */
  list(): string[] {
    return this.entryList.map((entry) => entry.name);
  }

  entries(): ZipEntry[] {
    return [...this.entryList];
  }

  has(name: string): boolean {
    return this.entryList.some((entry) => entry.name === name);
  }

  /** 按名读取并解压。条目不存在返回 undefined；加密或方法不支持则抛错。 */
  read(name: string): Buffer | undefined {
    const entry = this.entryList.find((item) => item.name === name);
    if (entry === undefined) return undefined;
    return this.readEntry(entry);
  }

  /** 按前缀匹配读取，用于 word/footer1.xml、footer2.xml 这类不定名部件。 */
  readMatching(pattern: RegExp): Array<{ name: string; data: Buffer }> {
    return this.entryList
      .filter((entry) => pattern.test(entry.name))
      .map((entry) => ({ name: entry.name, data: this.readEntry(entry) }));
  }

  private readEntry(entry: ZipEntry): Buffer {
    if (entry.encrypted) {
      throw new Error(`条目已加密，无法读取：${entry.name}。请提供未加密的压缩包。`);
    }

    // 本地头长度可变（文件名与扩展字段），必须从本地头现场读取，
    // 不能沿用中央目录里的长度 —— 两者允许不一致。
    const offset = entry.localHeaderOffset;
    const nameLength = this.source.readUInt16LE(offset + 26);
    const extraLength = this.source.readUInt16LE(offset + 28);
    const dataStart = offset + 30 + nameLength + extraLength;
    const raw = this.source.subarray(dataStart, dataStart + entry.compressedSize);

    if (entry.method === METHOD_STORED) return Buffer.from(raw);
    if (entry.method === METHOD_DEFLATE) return inflateRawSync(raw);
    throw new Error(`不支持的压缩方法 ${entry.method}：${entry.name}`);
  }
}

export function readZip(data: Buffer): ZipArchive {
  const eocdOffset = findEocd(data);
  if (eocdOffset === -1) throw new Error("不是有效的 ZIP：未找到中央目录结束记录");

  rejectZip64(data, eocdOffset);

  const entryCount = data.readUInt16LE(eocdOffset + 10);
  let cursor = data.readUInt32LE(eocdOffset + 16);
  const entries: ZipEntry[] = [];
  let totalUncompressed = 0;

  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > data.length) throw new Error("中央目录越界，压缩包可能损坏");
    if (data.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
      throw new Error(`中央目录第 ${index + 1} 项签名错误，压缩包可能损坏`);
    }

    const flags = data.readUInt16LE(cursor + 8);
    const method = data.readUInt16LE(cursor + 10);
    const crc = data.readUInt32LE(cursor + 16);
    const compressedSize = data.readUInt32LE(cursor + 20);
    const uncompressedSize = data.readUInt32LE(cursor + 24);
    const nameLength = data.readUInt16LE(cursor + 28);
    const extraLength = data.readUInt16LE(cursor + 30);
    const commentLength = data.readUInt16LE(cursor + 32);
    const localHeaderOffset = data.readUInt32LE(cursor + 42);

    // 位 11 置位表示文件名为 UTF-8。未置位时理论上是 CP437，但中文打包器
    // 普遍写 UTF-8 而不置位，按 UTF-8 解更贴近实际。
    const name = data.subarray(cursor + 46, cursor + 46 + nameLength).toString("utf8");

    assertSafeName(name);

    // 目录条目：名字以 / 结尾。实测真实 docx 含 _rels/、word/、word/_rels/
    // 三个零长度目录条目，不能当成空文件交给上层。
    const isDirectory = name.endsWith("/");
    if (!isDirectory) {
      totalUncompressed += uncompressedSize;
      if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED) {
        throw new Error(`解压总量超过 ${MAX_TOTAL_UNCOMPRESSED} 字节上限，疑似压缩炸弹`);
      }

      entries.push({
        name,
        compressedSize,
        uncompressedSize,
        method,
        encrypted: (flags & FLAG_ENCRYPTED) !== 0,
        crc32: crc,
        localHeaderOffset,
      });
    }

    cursor += 46 + nameLength + extraLength + commentLength;
  }

  return new ZipArchive(data, entries);
}

/**
 * 从尾部反向搜索 EOCD 签名。EOCD 后可跟最长 65535 字节的注释，
 * 因此搜索窗口取 65557 字节（22 字节固定头 + 65535 注释）。
 */
function findEocd(data: Buffer): number {
  const minimum = Math.max(0, data.length - 65557);
  for (let offset = data.length - 22; offset >= minimum; offset -= 1) {
    if (data.readUInt32LE(offset) === EOCD_SIGNATURE) return offset;
  }
  return -1;
}

function rejectZip64(data: Buffer, eocdOffset: number): void {
  const entryCount = data.readUInt16LE(eocdOffset + 10);
  const centralOffset = data.readUInt32LE(eocdOffset + 16);

  // 0xFFFF/0xFFFFFFFF 是 ZIP64 的溢出哨兵值。
  if (entryCount === 0xffff || centralOffset === 0xffffffff) {
    throw new Error("检测到 ZIP64 格式，暂不支持。支撑材料请用常规 ZIP 重新打包。");
  }

  if (eocdOffset >= 20 && data.readUInt32LE(eocdOffset - 20) === ZIP64_LOCATOR_SIGNATURE) {
    throw new Error("检测到 ZIP64 格式，暂不支持。支撑材料请用常规 ZIP 重新打包。");
  }
}

/**
 * 拒绝可能逃逸解压目录的名字。
 *
 * 本项目不解压到磁盘，但文件名会进入报告、日志与附录清单；含 .. 或绝对路径的
 * 名字要么是打包工具异常，要么是刻意构造，两种都该让人知道而不是静默接受。
 */
function assertSafeName(name: string): void {
  if (name.includes("\0")) throw new Error(`条目名含空字节：${JSON.stringify(name)}`);

  const segments = name.split(/[/\\]/);
  if (segments.includes("..")) {
    throw new Error(`条目名含非法路径穿越：${name}`);
  }
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) {
    throw new Error(`条目名为绝对路径：${name}`);
  }
}
