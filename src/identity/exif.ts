/**
 * JPEG EXIF 解析。
 *
 * 图片元数据是身份泄露的高发面：相机型号、GPS 坐标、软件署名、作者字段都
 * 可能带出学校或姓名，而人工无法逐张核对。报名须知特别提醒把「文档属性」
 * 明确列为禁止出现参赛队信息的位置。
 *
 * 只解析元数据，绝不解码像素 —— 图像解码器是常见的内存安全漏洞面，而本工具
 * 处理的是来源不完全可控的压缩包内容。
 *
 * 参考 TIFF 6.0 与 Exif 2.32。字节序由 TIFF 头的 "II"/"MM" 决定。
 */

export type ExifData = Record<string, string | number>;

const SOI = 0xffd8;
const APP1 = 0xffe1;
const SOS = 0xffda;

/** 需要提取的 IFD0 标签。其余标签与身份无关，不浪费解析。 */
const IFD0_TAGS: Record<number, string> = {
  0x010e: "ImageDescription",
  0x010f: "Make",
  0x0110: "Model",
  0x0131: "Software",
  0x013b: "Artist",
  0x8298: "Copyright",
  0x9c9b: "XPTitle",
  0x9c9d: "XPAuthor",
  0x9c9e: "XPKeywords",
  0x9c9f: "XPSubject",
};

const GPS_TAGS: Record<number, string> = {
  0x0001: "GPSLatitudeRef",
  0x0002: "GPSLatitude",
  0x0003: "GPSLongitudeRef",
  0x0004: "GPSLongitude",
};

const EXIF_IFD_POINTER = 0x8769;
const GPS_IFD_POINTER = 0x8825;

const TYPE_BYTE = 1;
const TYPE_ASCII = 2;
const TYPE_SHORT = 3;
const TYPE_LONG = 4;
const TYPE_RATIONAL = 5;

const TYPE_SIZES: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };

/** 单个 IFD 的最大条目数。防止损坏文件导致的超长循环。 */
const MAX_ENTRIES = 512;

export function readExif(data: Buffer): ExifData {
  try {
    return parse(data);
  } catch {
    // 解析失败返回空对象。损坏的 EXIF 不应让整次扫描失败 —— 赛前拿到
    // 「这张图无法读取元数据」的部分结果，远好过整个扫描崩掉。
    return {};
  }
}

function parse(data: Buffer): ExifData {
  if (data.length < 4) return {};
  if (data.readUInt16BE(0) !== SOI) return {};

  const app1 = findApp1(data);
  if (app1 === undefined) return {};

  // APP1 段以 "Exif\0\0" 开头，其后是 TIFF 结构。
  if (app1.length < 6 || app1.subarray(0, 4).toString("ascii") !== "Exif") return {};
  const tiff = app1.subarray(6);
  if (tiff.length < 8) return {};

  const byteOrder = tiff.subarray(0, 2).toString("ascii");
  const littleEndian = byteOrder === "II";
  if (!littleEndian && byteOrder !== "MM") return {};

  const reader = createReader(tiff, littleEndian);
  if (reader.uint16(2) !== 42) return {};

  const result: ExifData = {};
  const ifd0Offset = reader.uint32(4);

  const pointers = readIfd(reader, ifd0Offset, IFD0_TAGS, result);

  // ExifIFD 与 GPSIFD 通过 IFD0 的指针标签定位。
  const exifIfd = pointers.get(EXIF_IFD_POINTER);
  if (exifIfd !== undefined) readIfd(reader, exifIfd, IFD0_TAGS, result);

  const gpsIfd = pointers.get(GPS_IFD_POINTER);
  if (gpsIfd !== undefined) {
    const gps: ExifData = {};
    readIfd(reader, gpsIfd, GPS_TAGS, gps);
    mergeGps(gps, result);
  }

  return result;
}

function findApp1(data: Buffer): Buffer | undefined {
  let offset = 2;

  while (offset + 4 <= data.length) {
    const marker = data.readUInt16BE(offset);

    // 到达图像数据即停止：之后没有元数据段。
    if (marker === SOS) return undefined;
    // 非标记字节说明结构异常，放弃解析。
    if ((marker & 0xff00) !== 0xff00) return undefined;

    const length = data.readUInt16BE(offset + 2);
    if (length < 2) return undefined;

    if (marker === APP1) {
      return data.subarray(offset + 4, Math.min(offset + 2 + length, data.length));
    }

    offset += 2 + length;
  }

  return undefined;
}

type Reader = {
  buffer: Buffer;
  uint16: (offset: number) => number;
  uint32: (offset: number) => number;
};

function createReader(buffer: Buffer, littleEndian: boolean): Reader {
  return {
    buffer,
    uint16: (offset) => (littleEndian ? buffer.readUInt16LE(offset) : buffer.readUInt16BE(offset)),
    uint32: (offset) => (littleEndian ? buffer.readUInt32LE(offset) : buffer.readUInt32BE(offset)),
  };
}

/** 读取一个 IFD，把已知标签写入 target，返回指针类标签的偏移。 */
function readIfd(reader: Reader, offset: number, tagMap: Record<number, string>, target: ExifData): Map<number, number> {
  const pointers = new Map<number, number>();
  if (offset + 2 > reader.buffer.length) return pointers;

  const count = Math.min(reader.uint16(offset), MAX_ENTRIES);

  for (let index = 0; index < count; index += 1) {
    const entryOffset = offset + 2 + index * 12;
    if (entryOffset + 12 > reader.buffer.length) break;

    const tag = reader.uint16(entryOffset);
    const type = reader.uint16(entryOffset + 2);
    const valueCount = reader.uint32(entryOffset + 4);

    if (tag === EXIF_IFD_POINTER || tag === GPS_IFD_POINTER) {
      pointers.set(tag, reader.uint32(entryOffset + 8));
      continue;
    }

    const name = tagMap[tag];
    if (name === undefined) continue;

    const value = readValue(reader, entryOffset, type, valueCount);
    if (value !== undefined) target[name] = value;
  }

  return pointers;
}

function readValue(reader: Reader, entryOffset: number, type: number, count: number): string | number | undefined {
  const size = TYPE_SIZES[type];
  if (size === undefined) return undefined;

  const totalBytes = size * count;
  // 4 字节以内的值内联在条目里，超过则条目存的是偏移。
  const dataOffset = totalBytes <= 4 ? entryOffset + 8 : reader.uint32(entryOffset + 8);
  if (dataOffset + totalBytes > reader.buffer.length) return undefined;

  if (type === TYPE_ASCII) {
    const raw = reader.buffer.subarray(dataOffset, dataOffset + count);
    const text = raw.toString("utf8").replace(/\0+$/, "").trim();
    return text === "" ? undefined : text;
  }

  if (type === TYPE_BYTE) {
    // XP* 标签是 UTF-16LE 编码的 BYTE 数组。
    const raw = reader.buffer.subarray(dataOffset, dataOffset + count);
    const text = raw.toString("utf16le").replace(/\0+$/, "").trim();
    return text === "" ? undefined : text;
  }

  if (type === TYPE_SHORT) return reader.uint16(dataOffset);
  if (type === TYPE_LONG) return reader.uint32(dataOffset);

  if (type === TYPE_RATIONAL) {
    // GPS 坐标为三组有理数（度、分、秒），在此转为十进制度。
    if (count === 3) {
      const parts: number[] = [];
      for (let index = 0; index < 3; index += 1) {
        const partOffset = dataOffset + index * 8;
        const numerator = reader.uint32(partOffset);
        const denominator = reader.uint32(partOffset + 4);
        parts.push(denominator === 0 ? 0 : numerator / denominator);
      }
      return parts[0]! + parts[1]! / 60 + parts[2]! / 3600;
    }

    const numerator = reader.uint32(dataOffset);
    const denominator = reader.uint32(dataOffset + 4);
    return denominator === 0 ? 0 : numerator / denominator;
  }

  return undefined;
}

/** 把 GPS IFD 的结果按南北东西符号合并进主结果。 */
function mergeGps(gps: ExifData, target: ExifData): void {
  const latitude = gps.GPSLatitude;
  if (typeof latitude === "number") {
    target.GPSLatitude = gps.GPSLatitudeRef === "S" ? -latitude : latitude;
  }

  const longitude = gps.GPSLongitude;
  if (typeof longitude === "number") {
    target.GPSLongitude = gps.GPSLongitudeRef === "W" ? -longitude : longitude;
  }
}

/** 判断缓冲区是否为可解析 EXIF 的图片格式。 */
export function isJpeg(data: Buffer): boolean {
  return data.length >= 3 && data.readUInt16BE(0) === SOI;
}

export function isPng(data: Buffer): boolean {
  return data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
}

/**
 * 读取 PNG 的 tEXt/iTXt 文本块。
 *
 * PNG 没有 EXIF，但 tEXt 块常被绘图工具写入作者与软件信息，
 * matplotlib 默认就会写 Software 字段。
 */
export function readPngText(data: Buffer): ExifData {
  if (!isPng(data)) return {};

  const result: ExifData = {};
  let offset = 8;

  try {
    while (offset + 12 <= data.length) {
      const length = data.readUInt32BE(offset);
      const type = data.subarray(offset + 4, offset + 8).toString("ascii");

      if (type === "IEND") break;

      if (type === "tEXt" || type === "iTXt") {
        const chunk = data.subarray(offset + 8, offset + 8 + length);
        const separator = chunk.indexOf(0);
        if (separator > 0) {
          const key = chunk.subarray(0, separator).toString("latin1");
          const value = chunk
            .subarray(separator + 1)
            .toString("utf8")
            .replaceAll("\0", " ")
            .trim();
          if (value !== "") result[key] = value;
        }
      }

      offset += 12 + length;
    }
  } catch {
    return result;
  }

  return result;
}
