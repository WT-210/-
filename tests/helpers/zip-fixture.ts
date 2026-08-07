import { deflateRawSync } from "node:zlib";

/**
 * 测试用 ZIP 构造器。
 *
 * 刻意不复用生产解析器的任何代码：夹具按 PKZIP 规范独立写出本地头、中央目录、
 * CRC32 与 EOCD，生产解析器独立读回。两边若共用实现，同一个 bug 会同时存在于
 * 写与读两侧而测不出来。
 *
 * 参考 APPNOTE.TXT 4.3.7（本地头）、4.3.12（中央目录）、4.3.16（EOCD）。
 */

export type ZipEntryInput = {
  name: string;
  /** 目录条目传空 Buffer。 */
  data: Buffer | string;
  /** 0 = stored，8 = deflate。默认 8。 */
  method?: 0 | 8;
};

const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const EOCD_SIGNATURE = 0x06054b50;

const CRC_TABLE = buildCrcTable();

function buildCrcTable(): Int32Array {
  const table = new Int32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value;
  }
  return table;
}

export function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function makeZip(entries: ZipEntryInput[]): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");

    // 目录条目（名字以 / 结尾）一律 stored 且零长度，符合真实打包器行为。
    const isDirectory = entry.name.endsWith("/");
    const method = isDirectory ? 0 : (entry.method ?? 8);
    const stored = isDirectory ? Buffer.alloc(0) : method === 8 ? deflateRawSync(raw) : raw;
    const checksum = crc32(raw);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(LOCAL_SIGNATURE, 0);
    localHeader.writeUInt16LE(20, 4); // 解压所需版本 2.0
    localHeader.writeUInt16LE(0x0800, 6); // 通用位标记：位 11 = 文件名为 UTF-8
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10); // 修改时间
    localHeader.writeUInt16LE(0, 12); // 修改日期
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(stored.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28); // 扩展字段长度

    localChunks.push(localHeader, nameBytes, stored);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(CENTRAL_SIGNATURE, 0);
    centralHeader.writeUInt16LE(20, 4); // 创建版本
    centralHeader.writeUInt16LE(20, 6); // 解压所需版本
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(stored.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30); // 扩展字段
    centralHeader.writeUInt16LE(0, 32); // 注释
    centralHeader.writeUInt16LE(0, 34); // 起始磁盘号
    centralHeader.writeUInt16LE(0, 36); // 内部属性
    centralHeader.writeUInt32LE(isDirectory ? 0x10 : 0, 38); // 外部属性：0x10 = 目录
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, nameBytes);

    offset += localHeader.length + nameBytes.length + stored.length;
  }

  const central = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIGNATURE, 0);
  eocd.writeUInt16LE(0, 4); // 本磁盘号
  eocd.writeUInt16LE(0, 6); // 中央目录起始磁盘号
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // 注释长度

  return Buffer.concat([...localChunks, central, eocd]);
}

/** 构造声明了加密标记的 ZIP，用于验证解析器拒绝加密条目。 */
export function makeEncryptedZip(name: string, data: string): Buffer {
  const zip = makeZip([{ name, data, method: 0 }]);
  // 置本地头与中央目录的通用位标记位 0（加密）。
  zip.writeUInt16LE(0x0801, 6);
  const centralOffset = zip.readUInt32LE(zip.length - 6);
  zip.writeUInt16LE(0x0801, centralOffset + 8);
  return zip;
}
