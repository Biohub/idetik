/**
 * A chunk of labels as a tree with 4 x 4 x 4 children per node.
 *
 * The idea
 * --------
 * Label images are mostly large regions of one label. The tree stores
 * nothing for such a region and spends its words where labels meet.
 *
 * A node covers a cube of voxels and has 64 children, each covering a cube
 * a quarter of its edge. A child is either
 *
 *   uniform  every voxel in it has one label; only the label is stored
 *   mixed    it has more than one label; it is a node of its own
 *
 * The lowest nodes cover 16^3 voxels, so their children are 4^3 voxels. A
 * mixed child there is not a node: its 64 voxels' labels are stored.
 *
 * "The labels of 64 things" comes up twice, for the uniform children of a
 * node and for the voxels of a mixed 4^3 child. Both are stored the same
 * way, as a block: a short list of labels and an index into it per cell.
 * Identical blocks are stored once per chunk.
 *
 * The words
 * ---------
 * A chunk is one array of 32-bit words, in three parts:
 *
 *   nodes   four words each. The root is first, then the nodes of each
 *           level in turn. The mixed children of a node are consecutive.
 *   refs    for each lowest node, one block reference per mixed child.
 *   blocks  each a multiple of four words.
 *
 * Nodes and blocks start on multiples of four words so that, with the
 * words in an RGBA texture, a node or a two-label block is one fetch.
 *
 * A node is
 *
 *   [0] [1]  a bit per child, set where the child is mixed
 *   [2]      the address of its first mixed child: a node, or for the
 *            lowest nodes a ref
 *   [3]      a reference to the block holding its uniform children's labels
 *
 * A block reference is `address << 3 | code`:
 *
 *   code 7        every cell is background; there is no block
 *   code 0        [label, 0, 0, 0]: every cell has this label
 *   code 1, 2, 3  [64 indices of 1, 2 or 4 bits, then 2, 4 or 16 labels]
 *   code 4        [64 labels]
 *
 * Children and cells are numbered `x | y << 2 | z << 4` with x, y and z
 * from 0 to 3.
 *
 * The root covers a cube of 4^levels voxels a side, the smallest that
 * holds the chunk (see {@link labelTreeLevels}); voxels of the cube past
 * the chunk are background. A chunk of background alone is an empty array.
 *
 * This module has no dependencies, so it can be used on its own.
 */

/** A size or position in voxels as (x, y, z). */
export type LabelVec3 = readonly [number, number, number];

const NODE_WORDS = 4;
const CELLS = 64;

// Block codes.
const CODE_ONE_LABEL = 0;
const CODE_ALL_LABELS = 4;
const CODE_BACKGROUND = 7;
const BLOCK_WORDS = [4, 4, 8, 24, 64];
/** Codes 1, 2 and 3 hold indices of this many bits. */
const indexBits = (code: number) => 1 << (code - 1);

/** A cube's state while encoding: its one label, or this. */
const MIXED = -1;

/** The number of levels of the tree of a chunk of the given size. */
export function labelTreeLevels(size: LabelVec3): number {
  let levels = 2;
  while (4 ** levels < Math.max(size[0], size[1], size[2])) levels++;
  return levels;
}

// ---------------------------------------------------------------------------
// Encoding
// ---------------------------------------------------------------------------

/**
 * Encodes a chunk of dense labels stored x fastest. Labels are taken as
 * unsigned 32-bit integers.
 */
export function encodeLabelTree(
  data: ArrayLike<number>,
  size: LabelVec3
): Uint32Array<ArrayBuffer> {
  const levels = labelTreeLevels(size);
  const blocks = new BlockStore();

  // Bottom up: which cubes are uniform? Level 1 is the 4^3 blocks of
  // voxels, and each level above groups 4 x 4 x 4 cubes of the one below.
  const leaves = scanLeaves(data, size, blocks);
  const grids: Grid[] = [];
  grids[1] = leaves.grid;
  for (let level = 2; level <= levels; level++) {
    grids[level] = groupCubes(grids[level - 1]);
  }
  if (grids[levels].state[0] === 0) return new Uint32Array(0);

  // Top down: the nodes and refs, then the blocks after them.
  const head = writeNodes(grids, levels, leaves.refs, blocks);
  const blocksStart = NODE_WORDS * Math.ceil(head.words.length / NODE_WORDS);
  const out = new Uint32Array(blocksStart + blocks.length);
  out.set(head.words);
  out.set(blocks.words.subarray(0, blocks.length), blocksStart);

  // Block references were made relative to the blocks' start.
  const resolve = (at: number) => {
    if ((out[at] & 7) !== CODE_BACKGROUND) out[at] += blocksStart << 3;
  };
  for (let node = 0; node < head.nodeWords; node += NODE_WORDS) {
    resolve(node + 3);
  }
  for (let ref = head.nodeWords; ref < head.words.length; ref++) resolve(ref);
  return out;
}

/** The cubes of one level: each one's label, or MIXED. */
type Grid = { nx: number; ny: number; nz: number; state: Float64Array };

/** A cube's state; cubes past the grid are background. */
function stateAt(grid: Grid, x: number, y: number, z: number): number {
  return x < grid.nx && y < grid.ny && z < grid.nz
    ? grid.state[x + grid.nx * (y + grid.ny * z)]
    : 0;
}

/**
 * Level 1: the state of every 4^3 block of voxels, and for the mixed ones
 * a reference to a block of their labels.
 */
function scanLeaves(
  data: ArrayLike<number>,
  [sx, sy, sz]: LabelVec3,
  blocks: BlockStore
): { grid: Grid; refs: Uint32Array } {
  const nx = Math.ceil(sx / 4);
  const ny = Math.ceil(sy / 4);
  const nz = Math.ceil(sz / 4);
  const state = new Float64Array(nx * ny * nz);
  const refs = new Uint32Array(state.length);
  const cells = new Float64Array(CELLS);

  let at = 0;
  for (let z0 = 0; z0 < sz; z0 += 4) {
    const depth = Math.min(4, sz - z0);
    for (let y0 = 0; y0 < sy; y0 += 4) {
      const height = Math.min(4, sy - y0);
      let origin = sx * (y0 + sy * z0);
      for (let x0 = 0; x0 < sx; x0 += 4, origin += 4, at++) {
        const width = Math.min(4, sx - x0);
        const whole = width === 4 && height === 4 && depth === 4;

        // Most blocks are one label throughout.
        if (whole && isOneLabel(data, origin, sx, sy)) {
          state[at] = data[origin] >>> 0;
          continue;
        }

        // Otherwise read the block's voxels. Those past the chunk's edge
        // stay background.
        if (!whole) cells.fill(0);
        for (let z = 0; z < depth; z++) {
          for (let y = 0; y < height; y++) {
            const row = origin + sx * (y + sy * z);
            const cell = 4 * (y + 4 * z);
            for (let x = 0; x < width; x++) {
              cells[cell + x] = data[row + x] >>> 0;
            }
          }
        }
        let same = 1;
        while (same < CELLS && cells[same] === cells[0]) same++;
        if (same === CELLS) {
          state[at] = cells[0];
        } else {
          state[at] = MIXED;
          refs[at] = blocks.reference(cells);
        }
      }
    }
  }
  return { grid: { nx, ny, nz, state }, refs };
}

/**
 * Whether the 4^3 block of voxels starting at `origin` is one label. The
 * block must be inside the chunk, whose rows are `sx` voxels and whose
 * slices are `sy` rows.
 */
function isOneLabel(
  data: ArrayLike<number>,
  origin: number,
  sx: number,
  sy: number
): boolean {
  const label = data[origin];
  for (let z = 0; z < 4; z++) {
    for (let y = 0; y < 4; y++) {
      const row = origin + sx * (y + sy * z);
      if (
        data[row] !== label ||
        data[row + 1] !== label ||
        data[row + 2] !== label ||
        data[row + 3] !== label
      ) {
        return false;
      }
    }
  }
  return true;
}

/**
 * The level above: each cube groups 4 x 4 x 4 cubes of the level below,
 * and is uniform when they all are, with the same label.
 */
function groupCubes(below: Grid): Grid {
  const nx = Math.ceil(below.nx / 4);
  const ny = Math.ceil(below.ny / 4);
  const nz = Math.ceil(below.nz / 4);
  const state = new Float64Array(nx * ny * nz);
  let at = 0;
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++, at++) {
        let label = stateAt(below, 4 * x, 4 * y, 4 * z);
        for (let child = 1; child < CELLS && label !== MIXED; child++) {
          const other = stateAt(
            below,
            4 * x + (child & 3),
            4 * y + ((child >> 2) & 3),
            4 * z + (child >> 4)
          );
          if (other !== label) label = MIXED;
        }
        state[at] = label;
      }
    }
  }
  return { nx, ny, nz, state };
}

/**
 * The nodes, from the root down a level at a time so that a node's mixed
 * children are consecutive, followed by the lowest nodes' refs. The root
 * is always written, even where the whole chunk is one label.
 */
function writeNodes(
  grids: Grid[],
  levels: number,
  leafRefs: Uint32Array,
  blocks: BlockStore
): { words: number[]; nodeWords: number } {
  const words: number[] = [];
  const refs: number[] = [];
  const cells = new Float64Array(CELLS);
  // The cubes of this level that are nodes, as their x, y and z.
  let nodes = [[0, 0, 0]];
  for (let level = levels; level >= 2; level--) {
    const below = grids[level - 1];
    const lowest = level === 2;
    const mixedChildren: number[][] = [];
    // This level's nodes come next, then their children.
    let firstChild = words.length + NODE_WORDS * nodes.length;

    for (const [x, y, z] of nodes) {
      let maskLow = 0;
      let maskHigh = 0;
      let mixed = 0;
      // A label for the cells of mixed children, whose labels are not
      // read from the block: one it already has, to keep it small.
      let filler = 0;
      for (let child = CELLS - 1; child >= 0; child--) {
        const cx = 4 * x + (child & 3);
        const cy = 4 * y + ((child >> 2) & 3);
        const cz = 4 * z + (child >> 4);
        const state = stateAt(below, cx, cy, cz);
        cells[child] = state;
        if (state !== MIXED) filler = state;
      }
      for (let child = 0; child < CELLS; child++) {
        if (cells[child] !== MIXED) continue;
        cells[child] = filler;
        if (child < 32) maskLow |= 1 << child;
        else maskHigh |= 1 << (child - 32);
        mixed++;
        const cx = 4 * x + (child & 3);
        const cy = 4 * y + ((child >> 2) & 3);
        const cz = 4 * z + (child >> 4);
        if (lowest) refs.push(leafRefs[cx + below.nx * (cy + below.ny * cz)]);
        else mixedChildren.push([cx, cy, cz]);
      }
      words.push(
        maskLow >>> 0,
        maskHigh >>> 0,
        firstChild,
        blocks.reference(cells)
      );
      firstChild += lowest ? mixed : NODE_WORDS * mixed;
    }
    nodes = mixedChildren;
  }
  const nodeWords = words.length;
  for (const ref of refs) words.push(ref);
  return { words, nodeWords };
}

/**
 * The blocks of a chunk, each stored once. References are relative to the
 * start of the blocks.
 */
class BlockStore {
  public words = new Uint32Array(4096);
  public length = 0;

  // The block being added, before it is known to be new.
  private readonly packed_ = new Uint32Array(CELLS);
  private readonly labels_ = new Float64Array(17);
  private readonly indices_ = new Uint8Array(CELLS);

  // The reference of each block so far, by its code and words.
  private readonly references_ = new Map<string, number>();

  /** A reference to the block of these 64 cells' labels, added if new. */
  public reference(cells: Float64Array): number {
    const code = this.pack(cells);
    if (code === CODE_BACKGROUND) return CODE_BACKGROUND;
    const size = BLOCK_WORDS[code];
    const packed = this.packed_;

    const key = `${code}:${packed.subarray(0, size).join()}`;
    const known = this.references_.get(key);
    if (known !== undefined) return known;

    if (this.length + size > this.words.length) {
      const grown = new Uint32Array(2 * this.words.length);
      grown.set(this.words);
      this.words = grown;
    }
    this.words.set(packed.subarray(0, size), this.length);
    const reference = (this.length << 3) | code;
    this.length += size;
    this.references_.set(key, reference);
    return reference;
  }

  /** Writes the cells' block to `packed_` and returns its code. */
  private pack(cells: Float64Array): number {
    const packed = this.packed_;
    // The labels in order of appearance, and each cell's index among
    // them, up to 16 labels.
    const labels = this.labels_;
    const indices = this.indices_;
    let count = 0;
    for (let c = 0; c < CELLS && count <= 16; c++) {
      let index = 0;
      while (index < count && labels[index] !== cells[c]) index++;
      if (index === count) labels[count++] = cells[c];
      indices[c] = index;
    }
    if (count > 16) {
      packed.set(cells);
      return CODE_ALL_LABELS;
    }
    if (count === 1) {
      if (labels[0] === 0) return CODE_BACKGROUND;
      packed[0] = labels[0];
      packed[1] = packed[2] = packed[3] = 0;
      return CODE_ONE_LABEL;
    }
    const code = count <= 2 ? 1 : count <= 4 ? 2 : 3;
    const bits = indexBits(code);
    packed.fill(0, 0, BLOCK_WORDS[code]);
    for (let c = 0; c < CELLS; c++) {
      packed[(c * bits) >> 5] |= indices[c] << ((c * bits) & 31);
    }
    for (let k = 0; k < count; k++) packed[2 * bits + k] = labels[k];
    return code;
  }
}

// ---------------------------------------------------------------------------
// Decoding
// ---------------------------------------------------------------------------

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
    // Which child of the node the voxel is in: two bits of each coordinate.
    const shift = 2 * (level - 1);
    const child =
      ((x >> shift) & 3) |
      (((y >> shift) & 3) << 2) |
      (((z >> shift) & 3) << 4);

    // The child's bit is in the low or the high half of the mask.
    const low = words[node];
    const half = child < 32 ? low : words[node + 1];
    const bit = child & 31;
    if (((half >>> bit) & 1) === 0) {
      // A uniform child: its label is in the node's block.
      return blockLabel(words, words[node + 3], child);
    }

    // A mixed child: its place among the node's mixed children is the
    // number of mixed children before it.
    const before =
      popcount(half & ((1 << bit) - 1)) + (child < 32 ? 0 : popcount(low));
    const firstChild = words[node + 2];
    if (level === 2) {
      // A 4^3 block of voxels: the voxel's label is in its block.
      const cell = (x & 3) | ((y & 3) << 2) | ((z & 3) << 4);
      return blockLabel(words, words[firstChild + before], cell);
    }
    node = firstChild + NODE_WORDS * before;
  }
}

/** The label of one of a block's 64 cells. */
export function blockLabel(
  words: Uint32Array,
  reference: number,
  cell: number
) {
  const code = reference & 7;
  const at = reference >>> 3;
  if (code === CODE_BACKGROUND) return 0;
  if (code === CODE_ONE_LABEL) return words[at];
  if (code === CODE_ALL_LABELS) return words[at + cell];
  // The cell's index, then the label at that index after the indices.
  const bits = indexBits(code);
  const position = cell * bits;
  const index =
    (words[at + (position >> 5)] >>> (position & 31)) & ((1 << bits) - 1);
  return words[at + 2 * bits + index];
}

/** The number of set bits of a 32-bit word. */
function popcount(word: number): number {
  word = word - ((word >>> 1) & 0x55555555);
  word = (word & 0x33333333) + ((word >>> 2) & 0x33333333);
  return (((word + (word >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}
