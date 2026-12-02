/**
 * Label chunks held as Neuroglancer compressed_segmentation.
 *
 * A chunk is one single-channel stream of 32-bit labels with 8³ blocks
 * (https://github.com/google/neuroglancer/tree/master/src/sliceview/compressed_segmentation):
 * two header words per block, `tableOffset | bits << 24` and the offset of
 * the block's values, then for each block its values packed `bits` wide
 * and the table of labels they index. Offsets count 32-bit words from the
 * start of the chunk. Blocks whose labels are the same share a table.
 *
 * A chunk of background alone is an empty array.
 *
 * This module has no dependencies, so it can be used on its own.
 */

/** A size or position in voxels as (x, y, z). */
export type CsVec3 = readonly [number, number, number];

/** The edge of a block, in voxels. */
export const CS_BLOCK = 8;

const BLOCK_VOXELS = CS_BLOCK ** 3;
const MAX_TABLE_OFFSET = 1 << 24;

const blockLabels = new Uint32Array(BLOCK_VOXELS);
const tableValues: number[] = [];

/**
 * Encodes a chunk of dense labels stored x fastest. Labels are taken as
 * unsigned 32-bit integers.
 */
export function encodeCompressedSegmentation(
  data: ArrayLike<number>,
  size: CsVec3
): Uint32Array<ArrayBuffer> {
  const [sx, sy, sz] = size;
  const gx = Math.ceil(sx / CS_BLOCK);
  const gy = Math.ceil(sy / CS_BLOCK);
  const gz = Math.ceil(sz / CS_BLOCK);
  const headerWords = 2 * gx * gy * gz;
  let out = new Uint32Array(headerWords + 1024);
  let length = headerWords;
  const reserve = (extra: number) => {
    if (length + extra <= out.length) return;
    const grown = new Uint32Array(Math.max(2 * out.length, length + extra));
    grown.set(out.subarray(0, length));
    out = grown;
  };
  const checkTable = (table: number) => {
    if (table >= MAX_TABLE_OFFSET) {
      throw new Error("Chunk too large for compressed_segmentation");
    }
  };
  // Where the table of each set of labels already written starts.
  const tables = new Map<string, number>();
  const uniformTables = new Map<number, number>();
  const labels = blockLabels;
  let background = true;
  let header = 0;
  for (let bz = 0; bz < gz; bz++) {
    const nz = Math.min(CS_BLOCK, sz - bz * CS_BLOCK);
    for (let by = 0; by < gy; by++) {
      const ny = Math.min(CS_BLOCK, sy - by * CS_BLOCK);
      for (let bx = 0; bx < gx; bx++) {
        const nx = Math.min(CS_BLOCK, sx - bx * CS_BLOCK);
        const base = CS_BLOCK * (bx + sx * (by + sy * bz));
        const first = data[base] >>> 0;
        let uniform = true;
        let n = 0;
        for (let z = 0; z < nz; z++) {
          for (let y = 0; y < ny; y++) {
            let at = base + sx * (y + sy * z);
            for (let x = 0; x < nx; x++, at++) {
              const label = data[at] >>> 0;
              labels[n++] = label;
              if (label !== first) uniform = false;
            }
          }
        }
        if (uniform) {
          if (first !== 0) background = false;
          let table = uniformTables.get(first);
          if (table === undefined) {
            reserve(1);
            table = length;
            checkTable(table);
            out[length++] = first;
            uniformTables.set(first, table);
          }
          // Zero bits: the block is the one label in its table.
          out[header++] = table;
          out[header++] = length;
          continue;
        }
        background = false;
        tableValues.length = 0;
        let last = -1;
        for (let i = 0; i < n; i++) {
          const label = labels[i];
          if (label === last) continue;
          last = label;
          if (!tableValues.includes(label)) tableValues.push(label);
        }
        tableValues.sort((a, b) => a - b);
        const count = tableValues.length;
        const bits =
          count <= 2
            ? 1
            : count <= 4
              ? 2
              : count <= 16
                ? 4
                : count <= 256
                  ? 8
                  : 16;
        // Values are laid out for a whole block, whatever part of it lies
        // inside the chunk.
        const valueWords = (BLOCK_VOXELS * bits) / 32;
        reserve(valueWords + count);
        const values = length;
        out.fill(0, values, values + valueWords);
        length += valueWords;
        last = -1;
        let index = 0;
        n = 0;
        for (let z = 0; z < nz; z++) {
          for (let y = 0; y < ny; y++) {
            let bit = CS_BLOCK * (y + CS_BLOCK * z) * bits;
            for (let x = 0; x < nx; x++, bit += bits) {
              const label = labels[n++];
              if (label !== last) {
                last = label;
                index = tableValues.indexOf(label);
              }
              out[values + (bit >>> 5)] |= index << (bit & 31);
            }
          }
        }
        const key = tableValues.join(",");
        let table = tables.get(key);
        if (table === undefined) {
          table = length;
          checkTable(table);
          for (let i = 0; i < count; i++) out[length++] = tableValues[i];
          tables.set(key, table);
        }
        out[header++] = (table | (bits << 24)) >>> 0;
        out[header++] = values;
      }
    }
  }
  return background ? new Uint32Array(0) : out.slice(0, length);
}

/** The label at a voxel of an encoded chunk of the given size. */
export function compressedSegmentationLabel(
  words: Uint32Array,
  size: CsVec3,
  x: number,
  y: number,
  z: number
): number {
  if (words.length === 0) return 0;
  const gx = Math.ceil(size[0] / CS_BLOCK);
  const gy = Math.ceil(size[1] / CS_BLOCK);
  const header = 2 * ((x >> 3) + gx * ((y >> 3) + gy * (z >> 3)));
  const table = words[header] & 0xffffff;
  const bits = words[header] >>> 24;
  if (bits === 0) return words[table];
  const bit = ((x & 7) + CS_BLOCK * ((y & 7) + CS_BLOCK * (z & 7))) * bits;
  const word = words[words[header + 1] + (bit >>> 5)];
  return words[table + ((word >>> (bit & 31)) & ((1 << bits) - 1))];
}
