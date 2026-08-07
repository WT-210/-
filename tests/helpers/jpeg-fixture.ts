/**
 * 测试用 JPEG 构造器，含可控的 EXIF 段。
 *
 * 图片 EXIF 是身份泄露的高发面且人工几乎不可能核对全：相机型号、GPS 坐标、
 * 软件署名、作者字段都可能带出学校或姓名。报名须知特别提醒明确把「文档属性」
 * 列为禁止出现参赛队信息的位置。
 *
 * 只构造 EXIF 结构，不含真实图像数据 —— 扫描器只读元数据，不解码像素。
 */

export type ExifOptions = {
  Artist?: string;
  Software?: string;
  Make?: string;
  Model?: string;
  ImageDescription?: string;
  Copyright?: string;
  /** 十进制纬度。会转换为 EXIF 的度分秒有理数格式。 */
  GPSLatitude?: number;
  GPSLongitude?: number;
};

/** IFD0 标签号。 */
const TAGS = {
  ImageDescription: 0x010e,
  Make: 0x010f,
  Model: 0x0110,
  Software: 0x0131,
  Artist: 0x013b,
  Copyright: 0x8298,
  GPSInfo: 0x8825,
} as const;

const GPS_TAGS = {
  GPSLatitudeRef: 0x0001,
  GPSLatitude: 0x0002,
  GPSLongitudeRef: 0x0003,
  GPSLongitude: 0x0004,
} as const;

const TYPE_ASCII = 2;
const TYPE_RATIONAL = 5;

type Entry = { tag: number; type: number; count: number; payload: Buffer; inlineValue?: number };

export function makeJpegExif(options: ExifOptions = {}): Buffer {
  const exif = buildExifSegment(options);

  return Buffer.concat([
    Buffer.from([0xff, 0xd8]), // SOI
    Buffer.from([0xff, 0xe1]), // APP1
    uint16BE(exif.length + 2),
    exif,
    // 最小可辨识的图像段：不含真实像素，扫描器不解码。
    Buffer.from([0xff, 0xdb, 0x00, 0x43, 0x00]),
    Buffer.alloc(64, 0x10),
    Buffer.from([0xff, 0xd9]), // EOI
  ]);
}

function buildExifSegment(options: ExifOptions): Buffer {
  const header = Buffer.concat([Buffer.from("Exif", "ascii"), Buffer.from([0x00, 0x00])]);

  const asciiEntries: Array<{ tag: number; value: string }> = [];
  for (const key of ["ImageDescription", "Make", "Model", "Software", "Artist", "Copyright"] as const) {
    const value = options[key];
    if (value !== undefined) asciiEntries.push({ tag: TAGS[key], value });
  }

  const hasGps = options.GPSLatitude !== undefined || options.GPSLongitude !== undefined;

  // TIFF 头 8 字节 + IFD0。数据区紧随 IFD0 之后。
  const entryCount = asciiEntries.length + (hasGps ? 1 : 0);
  const ifd0Size = 2 + entryCount * 12 + 4;
  let dataOffset = 8 + ifd0Size;

  const entries: Entry[] = [];
  const dataChunks: Buffer[] = [];

  for (const item of asciiEntries) {
    const bytes = Buffer.concat([Buffer.from(item.value, "utf8"), Buffer.from([0x00])]);

    if (bytes.length <= 4) {
      // 4 字节以内直接内联在值字段里。
      const inline = Buffer.alloc(4);
      bytes.copy(inline);
      entries.push({ tag: item.tag, type: TYPE_ASCII, count: bytes.length, payload: inline });
    } else {
      entries.push({ tag: item.tag, type: TYPE_ASCII, count: bytes.length, payload: uint32BE(dataOffset) });
      dataChunks.push(bytes);
      dataOffset += bytes.length;
      // 数据区按 2 字节对齐。
      if (bytes.length % 2 === 1) {
        dataChunks.push(Buffer.from([0x00]));
        dataOffset += 1;
      }
    }
  }

  let gpsIfd: Buffer | undefined;
  if (hasGps) {
    const built = buildGpsIfd(options, dataOffset);
    entries.push({ tag: TAGS.GPSInfo, type: 4, count: 1, payload: uint32BE(dataOffset) });
    gpsIfd = built;
    dataOffset += built.length;
  }

  const ifd0 = Buffer.concat([
    uint16BE(entries.length),
    ...entries.map(encodeEntry),
    uint32BE(0), // 无 IFD1
  ]);

  const tiff = Buffer.concat([
    Buffer.from("MM", "ascii"), // 大端
    uint16BE(42),
    uint32BE(8), // IFD0 偏移
    ifd0,
    ...dataChunks,
    ...(gpsIfd === undefined ? [] : [gpsIfd]),
  ]);

  return Buffer.concat([header, tiff]);
}

function buildGpsIfd(options: ExifOptions, baseOffset: number): Buffer {
  const entries: Entry[] = [];
  const chunks: Buffer[] = [];

  const entryCount = (options.GPSLatitude === undefined ? 0 : 2) + (options.GPSLongitude === undefined ? 0 : 2);
  const ifdSize = 2 + entryCount * 12 + 4;
  let dataOffset = baseOffset + ifdSize;

  if (options.GPSLatitude !== undefined) {
    const ref = Buffer.alloc(4);
    ref.write(options.GPSLatitude >= 0 ? "N" : "S", "ascii");
    entries.push({ tag: GPS_TAGS.GPSLatitudeRef, type: TYPE_ASCII, count: 2, payload: ref });

    const dms = encodeDms(Math.abs(options.GPSLatitude));
    entries.push({ tag: GPS_TAGS.GPSLatitude, type: TYPE_RATIONAL, count: 3, payload: uint32BE(dataOffset) });
    chunks.push(dms);
    dataOffset += dms.length;
  }

  if (options.GPSLongitude !== undefined) {
    const ref = Buffer.alloc(4);
    ref.write(options.GPSLongitude >= 0 ? "E" : "W", "ascii");
    entries.push({ tag: GPS_TAGS.GPSLongitudeRef, type: TYPE_ASCII, count: 2, payload: ref });

    const dms = encodeDms(Math.abs(options.GPSLongitude));
    entries.push({ tag: GPS_TAGS.GPSLongitude, type: TYPE_RATIONAL, count: 3, payload: uint32BE(dataOffset) });
    chunks.push(dms);
    dataOffset += dms.length;
  }

  return Buffer.concat([uint16BE(entries.length), ...entries.map(encodeEntry), uint32BE(0), ...chunks]);
}

/** 十进制度转 EXIF 的度分秒有理数（三组 分子/分母）。 */
function encodeDms(value: number): Buffer {
  const degrees = Math.floor(value);
  const minutesFloat = (value - degrees) * 60;
  const minutes = Math.floor(minutesFloat);
  const seconds = Math.round((minutesFloat - minutes) * 60 * 100);

  return Buffer.concat([
    uint32BE(degrees),
    uint32BE(1),
    uint32BE(minutes),
    uint32BE(1),
    uint32BE(seconds),
    uint32BE(100),
  ]);
}

function encodeEntry(entry: Entry): Buffer {
  return Buffer.concat([uint16BE(entry.tag), uint16BE(entry.type), uint32BE(entry.count), entry.payload]);
}

function uint16BE(value: number): Buffer {
  const buffer = Buffer.alloc(2);
  buffer.writeUInt16BE(value);
  return buffer;
}

function uint32BE(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value);
  return buffer;
}
