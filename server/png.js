import {crc32} from 'node:zlib';

const signature = Buffer.from([137,80,78,71,13,10,26,10]);
const depths = {0:[1,2,4,8,16], 2:[8,16], 3:[1,2,4,8], 4:[8,16], 6:[8,16]};

// Bound dimensions before any decoder allocates its pixel buffer. Uploaded
// signatures are single-frame PNGs produced by the editor's canvas.
export function validPng(bytes, maxWidth=2048, maxHeight=2048) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 57 || !bytes.subarray(0,8).equals(signature)) return false;
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (!width || !height || width > maxWidth || height > maxHeight ||
      !depths[bytes[25]]?.includes(bytes[24]) || bytes[26] || bytes[27] || bytes[28] > 1) return false;
  let hasPixels = false, chunks = 0;
  for (let offset=8; offset+12 <= bytes.length; ) {
    const size = bytes.readUInt32BE(offset), end = offset+8+size;
    if (end+4 > bytes.length || ++chunks > 4096 ||
        crc32(bytes.subarray(offset+4,end)) !== bytes.readUInt32BE(end)) return false;
    const type = bytes.toString('latin1',offset+4,offset+8);
    if (offset === 8 ? type !== 'IHDR' || size !== 13 : type === 'IHDR') return false;
    if (type === 'acTL' || type === 'fcTL' || type === 'fdAT') return false;
    if (type === 'IDAT' && size) hasPixels = true;
    if (type === 'IEND') return hasPixels && !size && end+4 === bytes.length;
    offset = end + 4;
  }
  return false;
}
