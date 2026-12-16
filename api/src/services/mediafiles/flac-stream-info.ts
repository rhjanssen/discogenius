import fs from "node:fs";

export interface FlacStreamInfo {
  minBlockSize: number;
  maxBlockSize: number;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  totalSamples: number;
  /** Hex MD5 of the unencoded PCM, all zeroes when the encoder did not set it. */
  md5: string;
  vendor: string | null;
}

const HEADER_READ_LIMIT = 64 * 1024;

function readAt(fd: number, position: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  const read = fs.readSync(fd, buffer, 0, length, position);
  return buffer.subarray(0, read);
}

/**
 * Read STREAMINFO and the Vorbis comment vendor string. Seeks past PICTURE and
 * PADDING blocks, so only metadata headers are read, never audio frames.
 */
export function readFlacStreamInfo(filePath: string): FlacStreamInfo {
  const fd = fs.openSync(filePath, "r");
  try {
    let position = 0;
    const marker = readAt(fd, 0, 4);
    if (marker.toString("latin1") === "ID3") {
      const id3 = readAt(fd, 0, 10);
      const size = ((id3[6] & 0x7f) << 21) | ((id3[7] & 0x7f) << 14) | ((id3[8] & 0x7f) << 7) | (id3[9] & 0x7f);
      position = 10 + size;
    }
    if (readAt(fd, position, 4).toString("latin1") !== "fLaC") {
      throw new Error(`Not a FLAC stream: ${filePath}`);
    }
    position += 4;
    let info: Omit<FlacStreamInfo, "vendor"> | null = null;
    let vendor: string | null = null;
    for (;;) {
      const header = readAt(fd, position, 4);
      if (header.length < 4) throw new Error(`Truncated FLAC metadata: ${filePath}`);
      const last = (header[0] & 0x80) !== 0;
      const type = header[0] & 0x7f;
      const length = header.readUIntBE(1, 3);
      const body = position + 4;
      if (type === 0) {
        const data = readAt(fd, body, 34);
        if (data.length < 34) throw new Error(`Truncated FLAC STREAMINFO: ${filePath}`);
        const packed = data.readBigUInt64BE(10);
        info = {
          minBlockSize: data.readUInt16BE(0),
          maxBlockSize: data.readUInt16BE(2),
          sampleRate: Number(packed >> 44n),
          channels: Number((packed >> 41n) & 0x7n) + 1,
          bitsPerSample: Number((packed >> 36n) & 0x1fn) + 1,
          totalSamples: Number(packed & 0xfffffffffn),
          md5: data.subarray(18, 34).toString("hex"),
        };
      } else if (type === 4) {
        const data = readAt(fd, body, Math.min(length, HEADER_READ_LIMIT));
        const vendorLength = data.length >= 4 ? data.readUInt32LE(0) : 0;
        if (vendorLength > 0 && 4 + vendorLength <= data.length) {
          vendor = data.subarray(4, 4 + vendorLength).toString("utf8");
        }
      }
      position = body + length;
      if (last || (info && vendor !== null)) break;
    }
    if (!info) throw new Error(`FLAC stream has no STREAMINFO: ${filePath}`);
    return { ...info, vendor };
  } finally {
    fs.closeSync(fd);
  }
}
