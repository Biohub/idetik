/**
 * A chunk of labels as a tree with 4 x 4 x 4 children per node.
 *
 * A node covers a cube of voxels and has 64 children, each a quarter of
 * its edge. A child is uniform (one label, nothing more stored) or mixed
 * (a node of its own). The lowest nodes' mixed children are 4 x 4 x 4
 * voxels. The labels of a set of 64 cells, whether a node's uniform
 * children or the voxels of a 4^3 block, are held as a "block": a few
 * labels and an index per cell. Identical blocks are stored once.
 *
 * Nodes and blocks are groups of four words, so that as an RGBA texture
 * a node or a two-label block is one fetch:
 *
 *   nodes   the root first, then level by level; a node's mixed children
 *           are consecutive
 *   refs    for the lowest nodes, a block reference per mixed child
 *   blocks
 *
 * Node: [mixed mask low, mixed mask high, first child, block reference
 * for the uniform children]. The first child is the address of a node,
 * or for the lowest nodes of a block reference.
 *
 * Block reference: address << 3 | code.
 *   7        background; no address
 *   0        [label]
 *   1, 2, 3  [64 indices of 1, 2 or 4 bits, then 2, 4 or 16 labels]
 *   4        [64 labels]
 *
 * The root covers (4^levels)^3 voxels, see {@link labelTreeLevels}. A
 * chunk of background alone is an empty array.
 *
 * This module has no dependencies, so it can be used on its own.
 */

/** A size or position in voxels as (x, y, z). */
export type LabelVec3 = readonly [number, number, number];

const MIXED = -1;
const BACKGROUND = 7;
const BLOCK_WORDS = [4, 4, 8, 24, 64];
const integerArrays = [
  Int8Array,
  Uint8Array,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
];

/** The number of levels of the tree of a chunk of the given size. */
export function labelTreeLevels(size: LabelVec3): number {
  let levels = 2;
  while (4 ** levels < Math.max(size[0], size[1], size[2])) levels++;
  return levels;
}

/**
 * Encodes a chunk of dense labels stored x fastest. Labels are taken as
 * unsigned 32-bit integers.
 */
export function encodeLabelTree(
  data: ArrayLike<number>,
  size: LabelVec3
): Uint32Array<ArrayBuffer> {
  const [sx, sy, sz] = size;
  const levels = labelTreeLevels(size);

  // Blocks, each stored once, with references relative to their start.
  let blocks = new Uint32Array(4096);
  let blocksLength = 0;
  const seen = new Map<number, number>();
  const scratch = new Uint32Array(64);
  const labels = new Float64Array(17);
  const indices = new Uint8Array(64);
  const intern = (cells: Float64Array): number => {
    // The block's labels in order of appearance, and each cell's.
    let count = 0;
    for (let i = 0; i < 64 && count <= 16; i++) {
      let k = 0;
      while (k < count && labels[k] !== cells[i]) k++;
      if (k === count) labels[count++] = cells[i];
      indices[i] = k;
    }
    if (count === 1 && labels[0] === 0) return BACKGROUND;
    const code =
      count === 1 ? 0 : count <= 2 ? 1 : count <= 4 ? 2 : count <= 16 ? 3 : 4;
    const words = BLOCK_WORDS[code];
    scratch.fill(0, 0, words);
    if (code === 0) {
      scratch[0] = labels[0];
    } else if (code === 4) {
      scratch.set(cells);
    } else {
      const bits = 1 << (code - 1);
      for (let i = 0; i < 64; i++) {
        scratch[(i * bits) >> 5] |= indices[i] << ((i * bits) & 31);
      }
      for (let k = 0; k < count; k++) scratch[2 * bits + k] = labels[k];
    }
    let hash = code;
    for (let i = 0; i < words; i++) {
      hash = (Math.imul(hash ^ scratch[i], 0x9e3779b1) + (hash >>> 15)) | 0;
    }
    // Blocks whose hashes collide take the slots that follow.
    for (;;) {
      const ref = seen.get(hash);
      if (ref === undefined) break;
      const at = ref >>> 3;
      let same = (ref & 7) === code;
      for (let i = 0; same && i < words; i++) {
        same = blocks[at + i] === scratch[i];
      }
      if (same) return ref;
      hash = (hash + 1) | 0;
    }
    if (blocksLength + words > blocks.length) {
      const grown = new Uint32Array(2 * blocks.length);
      grown.set(blocks);
      blocks = grown;
    }
    blocks.set(scratch.subarray(0, words), blocksLength);
    const ref = (blocksLength << 3) | code;
    seen.set(hash, ref);
    blocksLength += words;
    return ref;
  };

  // A view of the labels 32 bits at a time, to compare runs of four.
  const bytes = integerArrays.some((type) => data instanceof type)
    ? (data as Uint8Array).BYTES_PER_ELEMENT
    : 0;
  const view = data as Uint8Array;
  const wide =
    bytes > 0 && view.byteOffset % 4 === 0 && (sx * bytes) % 4 === 0
      ? new Uint32Array(view.buffer, view.byteOffset, view.byteLength >> 2)
      : null;
  const repeat = bytes === 1 ? 0x01010101 : bytes === 2 ? 0x00010001 : 1;
  const rowStep = (sx * bytes) >> 2;
  const slabStep = rowStep * sy;
  // Each level's cubes: the label of a uniform one, or MIXED. Cubes and
  // voxels past the chunk's edge count as background.
  const grids: number[][] = [];
  const states: Float64Array[] = [];
  const stateOf = (level: number, x: number, y: number, z: number) => {
    const g = grids[level];
    return x < g[0] && y < g[1] && z < g[2]
      ? states[level][x + g[0] * (y + g[1] * z)]
      : 0;
  };
  let g = [Math.ceil(sx / 4), Math.ceil(sy / 4), Math.ceil(sz / 4)];
  const leaves = new Float64Array(g[0] * g[1] * g[2]);
  const leafRef = new Uint32Array(leaves.length);
  const cells = new Float64Array(64);
  let at = 0;
  for (let z0 = 0; z0 < sz; z0 += 4) {
    const nz = Math.min(4, sz - z0);
    for (let y0 = 0; y0 < sy; y0 += 4) {
      const ny = Math.min(4, sy - y0);
      let origin = sx * (y0 + sy * z0);
      for (let x0 = 0; x0 < sx; x0 += 4, origin += 4, at++) {
        const nx = Math.min(4, sx - x0);
        const whole = nx + ny + nz === 12;
        if (wide !== null && whole) {
          // One label throughout, compared 32 bits at a time?
          const pattern = Math.imul(data[origin], repeat) >>> 0;
          let same = true;
          let row = (origin * bytes) >> 2;
          for (let z = 0; same && z < 4; z++, row += slabStep) {
            for (let k = row; same && k < row + bytes; k++) {
              same =
                wide[k] === pattern &&
                wide[k + rowStep] === pattern &&
                wide[k + 2 * rowStep] === pattern &&
                wide[k + 3 * rowStep] === pattern;
            }
          }
          if (same) {
            leaves[at] = data[origin] >>> 0;
            continue;
          }
        }
        if (!whole) cells.fill(0);
        for (let z = 0; z < nz; z++) {
          for (let y = 0; y < ny; y++) {
            const row = origin + sx * (y + sy * z);
            for (let x = 0; x < nx; x++) {
              cells[x + 4 * (y + 4 * z)] = data[row + x] >>> 0;
            }
          }
        }
        let i = 1;
        while (i < 64 && cells[i] === cells[0]) i++;
        leaves[at] = i < 64 ? MIXED : cells[0];
        if (i < 64) leafRef[at] = intern(cells);
      }
    }
  }
  grids[1] = g;
  states[1] = leaves;
  for (let level = 2; level <= levels; level++) {
    const below = g;
    const stateBelow = states[level - 1];
    g = g.map((n) => Math.ceil(n / 4));
    const state = new Float64Array(g[0] * g[1] * g[2]);
    for (let z = 0; z < g[2]; z++) {
      for (let y = 0; y < g[1]; y++) {
        for (let x = 0; x < g[0]; x++) {
          let value = stateBelow[4 * (x + below[0] * (y + below[1] * z))];
          for (let c = 1; c < 64 && value !== MIXED; c++) {
            const cx = 4 * x + (c & 3);
            const cy = 4 * y + ((c >> 2) & 3);
            const cz = 4 * z + (c >> 4);
            const inside = cx < below[0] && cy < below[1] && cz < below[2];
            const child = inside
              ? stateBelow[cx + below[0] * (cy + below[1] * cz)]
              : 0;
            if (child !== value) value = MIXED;
          }
          state[x + g[0] * (y + g[1] * z)] = value;
        }
      }
    }
    grids[level] = g;
    states[level] = state;
  }
  if (states[levels][0] === 0) return new Uint32Array(0);

  // Nodes from the root down, a level at a time, so that a node's mixed
  // children are consecutive. The root is always written as a node.
  const head: number[] = [];
  let nodes = [[0, 0, 0]];
  let nodeWords = 0;
  for (let level = levels; level >= 2; level--) {
    const below = grids[level - 1];
    const next: number[][] = [];
    const refs: number[] = [];
    let childAt = head.length + 4 * nodes.length;
    for (const [x, y, z] of nodes) {
      let low = 0;
      let high = 0;
      let mixed = 0;
      let filler = 0;
      for (let c = 63; c >= 0; c--) {
        const child = [
          4 * x + (c & 3),
          4 * y + ((c >> 2) & 3),
          4 * z + (c >> 4),
        ];
        cells[c] = stateOf(level - 1, child[0], child[1], child[2]);
        if (cells[c] !== MIXED) filler = cells[c];
      }
      for (let c = 0; c < 64; c++) {
        if (cells[c] !== MIXED) continue;
        // A mixed child takes a label the block already has.
        cells[c] = filler;
        if (c < 32) low |= 1 << c;
        else high |= 1 << (c - 32);
        mixed++;
        const child = [
          4 * x + (c & 3),
          4 * y + ((c >> 2) & 3),
          4 * z + (c >> 4),
        ];
        if (level > 2) next.push(child);
        else
          refs.push(
            leafRef[child[0] + below[0] * (child[1] + below[1] * child[2])]
          );
      }
      head.push(low >>> 0, high >>> 0, childAt, intern(cells));
      childAt += level > 2 ? 4 * mixed : mixed;
    }
    nodeWords = head.length;
    for (const ref of refs) head.push(ref);
    nodes = next;
  }

  const blocksBase = 4 * Math.ceil(head.length / 4);
  const out = new Uint32Array(blocksBase + blocksLength);
  out.set(head);
  out.set(blocks.subarray(0, blocksLength), blocksBase);
  // Block references become addresses.
  for (let at = 3; at < head.length; at++) {
    if (at < nodeWords && at % 4 !== 3) continue;
    if ((out[at] & 7) !== BACKGROUND) out[at] += blocksBase << 3;
  }
  return out;
}

function popcount(v: number) {
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function blockLabel(words: Uint32Array, ref: number, cell: number) {
  const code = ref & 7;
  const at = ref >>> 3;
  if (code === BACKGROUND) return 0;
  if (code === 0) return words[at];
  if (code === 4) return words[at + cell];
  const bits = 1 << (code - 1);
  const bit = cell * bits;
  const index = (words[at + (bit >> 5)] >>> (bit & 31)) & ((1 << bits) - 1);
  return words[at + 2 * bits + index];
}

/** The label at a voxel of an encoded chunk whose tree has `levels` levels. */
export function labelTreeLabel(
  words: Uint32Array,
  levels: number,
  x: number,
  y: number,
  z: number
): number {
  if (words.length === 0) return 0;
  let node = 0;
  for (let level = levels; ; level--) {
    const shift = 2 * (level - 1);
    const child =
      ((x >> shift) & 3) |
      (((y >> shift) & 3) << 2) |
      (((z >> shift) & 3) << 4);
    const low = words[node];
    const high = words[node + 1];
    const mask = child < 32 ? low : high;
    if (((mask >>> (child & 31)) & 1) === 0) {
      return blockLabel(words, words[node + 3], child);
    }
    const rank =
      popcount(mask & ((1 << (child & 31)) - 1)) +
      (child < 32 ? 0 : popcount(low));
    if (level === 2) {
      const cell = (x & 3) | ((y & 3) << 2) | ((z & 3) << 4);
      return blockLabel(words, words[words[node + 2] + rank], cell);
    }
    node = words[node + 2] + 4 * rank;
  }
}
