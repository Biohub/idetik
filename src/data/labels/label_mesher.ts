/**
 * Surface nets for a chunk of labels.
 *
 * What it makes
 * -------------
 * Every label gets its own closed surface. Where two labels touch, each
 * gets a wall, so any label can be drawn or hidden on its own.
 *
 * The words used here:
 *
 *   voxel   a label. Voxel centers are on integer coordinates.
 *   cell    the cube between eight neighboring voxel centers. Cell
 *           (i, j, k) has voxels (i, j, k) to (i+1, j+1, k+1) at its
 *           corners.
 *   patch   one connected piece of one label's surface inside a cell.
 *           Usually a label has one; where two sheets of it pass through
 *           the same cell it has two, so they are not pinched together.
 *   vertex  one per patch, at the middle of the cell edges it crosses.
 *   quad    one per label per pair of neighboring voxels that differ: it
 *           joins the vertices in the four cells around that edge.
 *
 * Normals are the mesh's own: each vertex's is the area-weighted sum of
 * its quads'.
 *
 * A mesh per chunk
 * ----------------
 * Chunks are meshed one at a time, and the meshes must meet: no gaps, no
 * quad made twice, and matching normals where they join. So:
 *
 * - A chunk is meshed inside a window: itself and a halo of voxels read
 *   from its 26 neighbors.
 * - Each quad belongs to exactly one chunk, the one holding the voxel its
 *   edge leaves. Only those are returned. Where the volume starts, the
 *   first chunk also takes the edges that come in from outside.
 * - Cells along the chunk's faces are needed by both chunks, and both
 *   make their vertices, at the same places.
 * - The halo is as deep as the normals need: the quads around the chunk's
 *   vertices. Those extra vertices and quads are left out of what is
 *   returned.
 * - Normals are summed as integers, so the sums do not depend on the
 *   order of the quads and two chunks get the same normal for a vertex
 *   they both make.
 *
 * The steps
 * ---------
 *   1 labels    the label trees are written out as a dense array of the
 *               window
 *   2 surface   one walk over the cells makes each cell's vertices, then
 *               the quads of the three edges leaving its first corner
 *   3 normals   quads' area vectors are summed at their vertices
 *   4 own       the chunk's own vertices and quads are copied out
 *
 * Apart from the label tree and the patch tables this has no
 * dependencies, and it does not touch the DOM, so it runs in a worker.
 */
import { blockLabel, labelTreeLevels, type LabelVec3 } from "./label_tree";
import { PATCH_TABLES } from "./surface_patches";

/** A chunk of labels as a label tree, and its size in voxels. */
export type LabelChunk = { words: Uint32Array; size: LabelVec3 };

/**
 * A chunk and its 26 neighbors, at `(dx + 1) + 3 * ((dy + 1) + 3 * (dz + 1))`
 * for the neighbor `(dx, dy, dz)` chunks away, so the chunk itself is at
 * 13. `null` where the volume ends.
 */
export type LabelChunkNeighborhood = readonly (LabelChunk | null)[];

/** The surfaces of a chunk's labels. */
export type LabelMesh = {
  /**
   * Six floats per vertex: its position, then its unit normal. Positions
   * are in voxels from the chunk's first voxel, with voxel centers on
   * integers.
   */
  vertices: Float32Array<ArrayBuffer>;
  /** The label of each vertex. */
  labels: Uint32Array<ArrayBuffer>;
  /**
   * Three per triangle, six per quad: corners a b c, then c d a, so each
   * triangle's last corner is on the diagonal the two share.
   */
  indices: Uint32Array<ArrayBuffer>;
};

/**
 * Voxels read from the neighbors on each side. The chunk's quads need
 * the cells one voxel outside it, and their normals need the quads around
 * those cells.
 */
const HALO = 2;

const CENTER = 13;
/** Area vectors are summed in units of 1 / AREA_UNIT of a voxel face. */
const AREA_UNIT = 4096;

// The corners at the two ends of each of a cell's 12 edges, as in
// surface_patches.ts.
const EDGE_START = Uint8Array.of(0, 2, 4, 6, 0, 1, 4, 5, 0, 1, 2, 3);
const EDGE_END = Uint8Array.of(1, 3, 5, 7, 2, 3, 6, 7, 4, 5, 6, 7);

/**
 * Meshes the labels of a chunk. The meshes of adjacent chunks meet
 * without gaps and without quads in common.
 *
 * A chunk of background alone can still have quads, where a neighbor's
 * labels touch the face they share.
 *
 * @param neighborhood - The chunk and its 26 neighbors.
 */
export function meshLabelChunk(
  neighborhood: LabelChunkNeighborhood
): LabelMesh {
  const center = neighborhood[CENTER];
  if (neighborhood.length !== 27 || !center) {
    throw new Error("A chunk is meshed with its 26 neighbors");
  }
  if (neighborhood.every((chunk) => !chunk || chunk.words.length === 0)) {
    return emptyMesh();
  }
  const size = center.size;
  const window: LabelVec3 = [
    size[0] + 2 * HALO,
    size[1] + 2 * HALO,
    size[2] + 2 * HALO,
  ];
  const { labels, busy } = windowLabels(neighborhood, size, window);
  // A neighbor before the chunk owns the edges that cross into it.
  const low = [1, 3, 9].map((step) => (neighborhood[CENTER - step] ? 0 : -1));
  const surface = windowSurface(labels, busy, window, size, low);
  const normals = vertexNormals(surface);
  return ownMesh(surface, normals);
}

function emptyMesh(): LabelMesh {
  return {
    vertices: new Float32Array(0),
    labels: new Uint32Array(0),
    indices: new Uint32Array(0),
  };
}

/**
 * The cells of a window in groups of 4 x 4 x 4, and which groups may hold
 * a surface. The trees say where labels can change, so the walk over the
 * cells skips the groups that are not marked: most of a window.
 */
class BusyCells {
  public readonly nx: number;
  public readonly ny: number;
  public readonly marks: Uint8Array;
  private readonly cells_: readonly number[];

  constructor(window: LabelVec3) {
    this.cells_ = [window[0] - 1, window[1] - 1, window[2] - 1];
    this.nx = Math.ceil(this.cells_[0] / 4);
    this.ny = Math.ceil(this.cells_[1] / 4);
    this.marks = new Uint8Array(
      this.nx * this.ny * Math.ceil(this.cells_[2] / 4)
    );
  }

  /** Marks the groups of a box of cells, given by its first and last. */
  public mark(
    x0: number,
    x1: number,
    y0: number,
    y1: number,
    z0: number,
    z1: number
  ) {
    const [cx, cy, cz] = this.cells_;
    if (x1 < 0 || y1 < 0 || z1 < 0 || x0 >= cx || y0 >= cy || z0 >= cz) return;
    const bx0 = Math.max(x0, 0) >> 2;
    const bx1 = Math.min(x1, cx - 1) >> 2;
    const by0 = Math.max(y0, 0) >> 2;
    const by1 = Math.min(y1, cy - 1) >> 2;
    const bz0 = Math.max(z0, 0) >> 2;
    const bz1 = Math.min(z1, cz - 1) >> 2;
    for (let bz = bz0; bz <= bz1; bz++) {
      for (let by = by0; by <= by1; by++) {
        const row = this.nx * (by + this.ny * bz);
        this.marks.fill(1, row + bx0, row + bx1 + 1);
      }
    }
  }

  /**
   * Marks where a surface can be around a box of voxels, given by its
   * first voxel and the one past its last. A cell holds a surface when
   * its eight voxels are not all one label, so for a box of one label it
   * is the cells that reach across its faces, and for a box of several
   * it is every cell that touches it.
   */
  public markBox(low: number[], high: number[], oneLabel: boolean) {
    // The cells with a voxel in the box, along each axis.
    const [x0, y0, z0] = [low[0] - 1, low[1] - 1, low[2] - 1];
    const [x1, y1, z1] = [high[0] - 1, high[1] - 1, high[2] - 1];
    if (!oneLabel || high[0] - low[0] <= 8) {
      this.mark(x0, x1, y0, y1, z0, z1);
      return;
    }
    this.mark(x0, x0, y0, y1, z0, z1);
    this.mark(x1, x1, y0, y1, z0, z1);
    this.mark(x0, x1, y0, y0, z0, z1);
    this.mark(x0, x1, y1, y1, z0, z1);
    this.mark(x0, x1, y0, y1, z0, z0);
    this.mark(x0, x1, y0, y1, z1, z1);
  }
}

/**
 * Step 1: the labels of the window, x fastest, and the cells that may
 * hold a surface. Voxels outside the volume are background.
 */
function windowLabels(
  neighborhood: LabelChunkNeighborhood,
  size: LabelVec3,
  window: LabelVec3
): { labels: Uint32Array; busy: BusyCells } {
  const labels = new Uint32Array(window[0] * window[1] * window[2]);
  const busy = new BusyCells(window);
  neighborhood.forEach((chunk, i) => {
    if (!chunk) return;
    const offset = [
      (i % 3) - 1,
      (Math.floor(i / 3) % 3) - 1,
      Math.floor(i / 9) - 1,
    ];
    // Where the chunk's first voxel is in the window.
    const shift = offset.map(
      (d, axis) => HALO + (d < 0 ? -chunk.size[axis] : d > 0 ? size[axis] : 0)
    );
    fillFromTree(chunk, shift, labels, busy, window);
  });
  return { labels, busy };
}

/**
 * Writes the part of a chunk's labels that falls inside the window into
 * `out`, and marks where they can have a surface. Whole uniform children
 * are filled a row at a time; background is left as it is, and is not
 * marked: where it meets a label, the label's side is.
 */
function fillFromTree(
  chunk: LabelChunk,
  shift: number[],
  out: Uint32Array,
  busy: BusyCells,
  window: LabelVec3
) {
  const { words, size } = chunk;
  if (words.length === 0) return;
  // The chunk's voxels that are inside the window.
  const lo = shift.map((s) => Math.max(0, -s));
  const hi = shift.map((s, axis) => Math.min(size[axis], window[axis] - s));
  if (lo.some((l, axis) => l >= hi[axis])) return;

  const fill = (
    label: number,
    x0: number,
    y0: number,
    z0: number,
    edge: number
  ) => {
    const x1 = Math.min(x0 + edge, hi[0]);
    const y1 = Math.min(y0 + edge, hi[1]);
    const z1 = Math.min(z0 + edge, hi[2]);
    x0 = Math.max(x0, lo[0]);
    y0 = Math.max(y0, lo[1]);
    z0 = Math.max(z0, lo[2]);
    if (x0 >= x1) return;
    for (let z = z0; z < z1; z++) {
      for (let y = y0; y < y1; y++) {
        const row =
          shift[0] + window[0] * (y + shift[1] + window[1] * (z + shift[2]));
        out.fill(label, row + x0, row + x1);
      }
    }
  };

  // Marks a cube of the chunk's voxels, as far as it is in the window.
  const markCube = (
    x: number,
    y: number,
    z: number,
    edge: number,
    oneLabel: boolean
  ) => {
    const first = [x, y, z];
    busy.markBox(
      first.map((v, axis) => Math.max(v, lo[axis]) + shift[axis]),
      first.map((v, axis) => Math.min(v + edge, hi[axis]) + shift[axis]),
      oneLabel
    );
  };

  const visit = (
    node: number,
    level: number,
    x: number,
    y: number,
    z: number
  ) => {
    const edge = 4 ** (level - 1);
    const mixedLow = words[node];
    const mixedHigh = words[node + 1];
    let mixedBefore = 0;
    for (let child = 0; child < 64; child++) {
      const cx = x + edge * (child & 3);
      const cy = y + edge * ((child >> 2) & 3);
      const cz = z + edge * (child >> 4);
      const mixed =
        ((child < 32 ? mixedLow >>> child : mixedHigh >>> (child - 32)) & 1) ===
        1;
      const rank = mixedBefore;
      if (mixed) mixedBefore++;
      const outside =
        cx >= hi[0] ||
        cy >= hi[1] ||
        cz >= hi[2] ||
        cx + edge <= lo[0] ||
        cy + edge <= lo[1] ||
        cz + edge <= lo[2];
      if (outside) continue;
      if (!mixed) {
        const label = blockLabel(words, words[node + 3], child);
        if (label !== 0) {
          fill(label, cx, cy, cz, edge);
          markCube(cx, cy, cz, edge, true);
        }
      } else if (level === 2) {
        markCube(cx, cy, cz, edge, false);
        const reference = words[words[node + 2] + rank];
        for (let cell = 0; cell < 64; cell++) {
          const label = blockLabel(words, reference, cell);
          if (label === 0) continue;
          fill(
            label,
            cx + (cell & 3),
            cy + ((cell >> 2) & 3),
            cz + (cell >> 4),
            1
          );
        }
      } else {
        visit(words[node + 2] + 4 * rank, level - 1, cx, cy, cz);
      }
    }
  };
  visit(0, labelTreeLevels(size), 0, 0, 0);
}

/** A growing array of numbers of one type. */
class List<T extends Float32Array | Uint32Array | Int32Array | Uint8Array> {
  public length = 0;
  constructor(public data: T) {}

  public push(value: number) {
    if (this.length === this.data.length) {
      const grown = new (this.data.constructor as new (n: number) => T)(
        2 * this.data.length
      );
      grown.set(this.data);
      this.data = grown;
    }
    this.data[this.length++] = value;
  }
}

/** The vertices and quads of a window, the chunk's own and the halo's. */
type Surface = {
  vertexCount: number;
  /** Three per vertex, in voxels from the chunk's first voxel. */
  positions: Float32Array;
  vertexLabels: Uint32Array;
  /** 1 for the vertices of the chunk's own cells. */
  vertexOwn: Uint8Array;
  quadCount: number;
  /** Four vertices per quad, in order around it, facing out of its label. */
  quads: Uint32Array;
  /** 1 for the quads of the chunk's own edges. */
  quadOwn: Uint8Array;
};

/**
 * Step 2: one walk over the cells of the window that may hold a surface,
 * in the order of the window's cells. Each cell with a surface gets its
 * vertices, then the quads of the three edges that
 * leave its first corner: the other three cells around each of those
 * edges come earlier in the walk, so their vertices are already there.
 */
function windowSurface(
  labels: Uint32Array,
  busy: BusyCells,
  window: LabelVec3,
  size: LabelVec3,
  low: number[]
): Surface {
  const { count: patchCount, ofEdge, center } = PATCH_TABLES;
  const [wx, wy, wz] = window;
  const cx = wx - 1;
  const cy = wy - 1;
  // For each cell with a surface, its number; and by that number, the
  // vertex on each of its 12 edges for the label at each of the edge's
  // two ends.
  const cellNumber = new Int32Array(cx * cy * (wz - 1));
  const edgeVertex = new List(new Int32Array(24 << 12));
  let cells = 0;
  const positions = new List(new Float32Array(3 << 12));
  const vertexLabels = new List(new Uint32Array(1 << 12));
  const vertexOwn = new List(new Uint8Array(1 << 12));
  const quads = new List(new Uint32Array(4 << 12));
  const quadOwn = new List(new Uint8Array(1 << 12));

  // The steps from a cell's first voxel to its other seven corners.
  const c1 = 1;
  const c2 = wx;
  const c3 = wx + 1;
  const c4 = wx * wy;
  const c5 = c4 + 1;
  const c6 = c4 + wx;
  const c7 = c6 + 1;
  const corner = new Uint32Array(8);
  // For the edge along each axis from a cell's first corner: the three
  // other cells around it, as steps in cell index, then the number the
  // edge has in each of the four cells, counterclockwise seen from its
  // far end.
  const around = [
    [-cx, -cx - cx * cy, -cx * cy, 0, 1, 3, 2],
    [-cx * cy, -1 - cx * cy, -1, 4, 6, 7, 5],
    [-1, -1 - cx, -cx, 8, 9, 11, 10],
  ];
  // The cell's place, in cells from the chunk's first.
  const place = [0, 0, 0];

  for (let ck = 0; ck < wz - 1; ck++) {
    for (let cj = 0; cj < cy; cj++) {
      const groups = busy.nx * ((cj >> 2) + busy.ny * (ck >> 2));
      for (let ci = 0; ci < cx; ci++) {
        // Skip a group of cells that cannot hold a surface.
        if (busy.marks[groups + (ci >> 2)] === 0) {
          ci |= 3;
          continue;
        }
        const voxel = ci + wx * (cj + wy * ck);
        const first = labels[voxel];
        if (
          labels[voxel + c1] === first &&
          labels[voxel + c2] === first &&
          labels[voxel + c3] === first &&
          labels[voxel + c4] === first &&
          labels[voxel + c5] === first &&
          labels[voxel + c6] === first &&
          labels[voxel + c7] === first
        ) {
          continue;
        }
        corner[0] = first;
        corner[1] = labels[voxel + c1];
        corner[2] = labels[voxel + c2];
        corner[3] = labels[voxel + c3];
        corner[4] = labels[voxel + c4];
        corner[5] = labels[voxel + c5];
        corner[6] = labels[voxel + c6];
        corner[7] = labels[voxel + c7];
        place[0] = ci - HALO;
        place[1] = cj - HALO;
        place[2] = ck - HALO;
        // The chunk's cells start one before its first voxel.
        const own =
          place[0] >= -1 &&
          place[0] < size[0] &&
          place[1] >= -1 &&
          place[1] < size[1] &&
          place[2] >= -1 &&
          place[2] < size[2];

        const cell = ci + cx * (cj + cy * ck);
        const table = 24 * cells;
        cellNumber[cell] = cells++;
        for (let n = 0; n < 24; n++) edgeVertex.push(-1);
        for (let m = 0; m < 8; m++) {
          const label = corner[m];
          if (label === 0) continue;
          // The corners the label is at, as bits. A label is handled at
          // the first corner it is at.
          let mask = 0;
          let seen = false;
          for (let n = 0; n < 8; n++) {
            if (corner[n] !== label) continue;
            if (n < m) seen = true;
            mask |= 1 << n;
          }
          if (seen) continue;
          const firstVertex = vertexLabels.length;
          for (let patch = 0; patch < patchCount[mask]; patch++) {
            for (let axis = 0; axis < 3; axis++) {
              positions.push(
                place[axis] + center[12 * mask + 3 * patch + axis]
              );
            }
            vertexLabels.push(label);
            vertexOwn.push(own ? 1 : 0);
          }
          for (let edge = 0; edge < 12; edge++) {
            const atStart = (mask >> EDGE_START[edge]) & 1;
            if (atStart === ((mask >> EDGE_END[edge]) & 1)) continue;
            edgeVertex.data[table + 2 * edge + (atStart ? 0 : 1)] =
              firstVertex + ofEdge[12 * mask + edge];
          }
        }

        for (let axis = 0; axis < 3; axis++) {
          const far = corner[1 << axis];
          const u = (axis + 1) % 3;
          const v = (axis + 2) % 3;
          // A quad joins the four cells around its edge, so the edges on
          // the low faces of the window have none.
          if (far === first || place[u] === -HALO || place[v] === -HALO) {
            continue;
          }
          // An edge is the chunk's when the voxel it leaves is.
          const mine =
            place[axis] >= low[axis] &&
            place[axis] < size[axis] &&
            place[u] >= 0 &&
            place[u] < size[u] &&
            place[v] >= 0 &&
            place[v] < size[v];
          const ring = around[axis];
          const tableB = 24 * cellNumber[cell + ring[0]];
          const tableC = 24 * cellNumber[cell + ring[1]];
          const tableD = 24 * cellNumber[cell + ring[2]];
          // The label the edge leaves, then the label it reaches.
          for (let end = 0; end < 2; end++) {
            if ((end === 0 ? first : far) === 0) continue;
            const a = edgeVertex.data[table + 2 * ring[3] + end];
            const b = edgeVertex.data[tableB + 2 * ring[4] + end];
            const c = edgeVertex.data[tableC + 2 * ring[5] + end];
            const d = edgeVertex.data[tableD + 2 * ring[6] + end];
            // Wound to face out of the label.
            quads.push(a);
            quads.push(end === 0 ? b : d);
            quads.push(c);
            quads.push(end === 0 ? d : b);
            quadOwn.push(mine ? 1 : 0);
          }
        }
      }
    }
  }
  return {
    vertexCount: vertexLabels.length,
    positions: positions.data,
    vertexLabels: vertexLabels.data,
    vertexOwn: vertexOwn.data,
    quadCount: quadOwn.length,
    quads: quads.data,
    quadOwn: quadOwn.data,
  };
}

/**
 * Step 3: a normal per vertex, three integers each, not yet of unit
 * length. Each quad's two triangles add their area vectors to their
 * vertices, so a vertex's normal is weighted by area.
 */
function vertexNormals(surface: Surface): Int32Array {
  const { vertexCount, quadCount, quads, positions } = surface;
  const sums = new Int32Array(3 * vertexCount);
  // The quad's other three corners, from its first.
  const to = new Float64Array(9);
  for (let q = 0; q < quadCount; q++) {
    const a = quads[4 * q];
    const b = quads[4 * q + 1];
    const c = quads[4 * q + 2];
    const d = quads[4 * q + 3];
    for (let axis = 0; axis < 3; axis++) {
      to[axis] = positions[3 * b + axis] - positions[3 * a + axis];
      to[3 + axis] = positions[3 * c + axis] - positions[3 * a + axis];
      to[6 + axis] = positions[3 * d + axis] - positions[3 * a + axis];
    }
    for (let axis = 0; axis < 3; axis++) {
      const u = (axis + 1) % 3;
      const v = (axis + 2) % 3;
      // Triangles a b c and a c d.
      const first = Math.round(
        (to[u] * to[3 + v] - to[v] * to[3 + u]) * AREA_UNIT
      );
      const second = Math.round(
        (to[3 + u] * to[6 + v] - to[3 + v] * to[6 + u]) * AREA_UNIT
      );
      sums[3 * a + axis] += first + second;
      sums[3 * b + axis] += first;
      sums[3 * c + axis] += first + second;
      sums[3 * d + axis] += second;
    }
  }
  return sums;
}

/** Step 4: the chunk's own vertices and quads, numbered from 0. */
function ownMesh(surface: Surface, normals: Int32Array): LabelMesh {
  const { vertexCount, quadCount, quads, positions } = surface;
  let ownQuads = 0;
  for (let q = 0; q < quadCount; q++) ownQuads += surface.quadOwn[q];
  if (ownQuads === 0) return emptyMesh();

  const renumbered = new Int32Array(vertexCount).fill(-1);
  let ownVertices = 0;
  for (let v = 0; v < vertexCount; v++) {
    if (surface.vertexOwn[v]) renumbered[v] = ownVertices++;
  }
  const vertices = new Float32Array(6 * ownVertices);
  const labels = new Uint32Array(ownVertices);
  for (let v = 0; v < vertexCount; v++) {
    const out = renumbered[v];
    if (out < 0) continue;
    const length = Math.hypot(
      normals[3 * v],
      normals[3 * v + 1],
      normals[3 * v + 2]
    );
    for (let axis = 0; axis < 3; axis++) {
      vertices[6 * out + axis] = positions[3 * v + axis];
      vertices[6 * out + 3 + axis] =
        length > 0 ? normals[3 * v + axis] / length : axis === 2 ? 1 : 0;
    }
    labels[out] = surface.vertexLabels[v];
  }

  const indices = new Uint32Array(6 * ownQuads);
  let at = 0;
  for (let q = 0; q < quadCount; q++) {
    if (!surface.quadOwn[q]) continue;
    const a = renumbered[quads[4 * q]];
    const b = renumbered[quads[4 * q + 1]];
    const c = renumbered[quads[4 * q + 2]];
    const d = renumbered[quads[4 * q + 3]];
    indices[at++] = a;
    indices[at++] = b;
    indices[at++] = c;
    indices[at++] = c;
    indices[at++] = d;
    indices[at++] = a;
  }
  return { vertices, labels, indices };
}
