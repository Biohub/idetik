/**
 * Surface nets for a chunk of labels, in WebGPU compute.
 *
 * What it makes
 * -------------
 * Every label gets its own closed surface. Where two labels touch, each
 * gets a wall, so any label can be drawn or hidden on its own.
 *
 * The words used here and in the shaders:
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
 * its quads', then averaged with its neighbors' a few times to even out
 * the shading without moving the surface.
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
 *   vertices, and one cell further for each smoothing pass. Those extra
 *   vertices and quads are numbered after the chunk's own and left out of
 *   what is returned.
 *
 * The passes
 * ----------
 *   1 materialize  one thread per voxel reads its label from the label
 *                  trees into a dense array of the window
 *   2 count        one thread per row of cells counts its vertices and
 *                  quads
 *     (host)       reads the counts back and gives each row its offsets
 *   3 vertices     writes each cell's vertices, and the id of its first
 *   4 quads        writes each quad as two triangles
 *   5 normals      sums quads' area vectors at their vertices
 *   6, 7 smoothing normalizes, then adds each vertex's neighbors' normals
 *   8 finish       writes the chunk's own vertices out as floats
 *
 * The shaders are in gpu_label_mesher_shaders.ts. Apart from the label
 * tree and the patch tables this has no dependencies, so it can be used
 * on its own.
 */
import { dispatchFor, GpuBuffers, GpuCompute } from "./gpu_compute";
import { EMPTY_CHUNK, SHADERS } from "./gpu_label_mesher_shaders";
import type { LabelVec3 } from "./label_tree";
import { PATCH_TABLES } from "./surface_patches";

export { gpuComputeAvailable as gpuLabelMeshingAvailable } from "./gpu_compute";

/** A chunk of labels as a label tree, and its size in voxels. */
export type LabelChunk = { words: Uint32Array; size: LabelVec3 };

/**
 * A chunk and its 26 neighbors, at `(dx + 1) + 3 * ((dy + 1) + 3 * (dz + 1))`
 * for the neighbor `(dx, dy, dz)` chunks away, so the chunk itself is at
 * 13. `null` where the volume ends.
 */
export type LabelChunkNeighborhood = readonly (LabelChunk | null)[];

/** The surfaces of a chunk's labels. */
export type GpuLabelMesh = {
  /**
   * Six floats per vertex: its position, then its unit normal. Positions
   * are in voxels from the chunk's first voxel, with voxel centers on
   * integers.
   */
  vertices: Float32Array;
  /** The label of each vertex. */
  labels: Uint32Array;
  /**
   * Three per triangle, six per quad: corners a b c, then c d a, so each
   * triangle's last corner is on the diagonal the two share.
   */
  indices: Uint32Array;
  /** Time on the GPU, and to read the mesh back, in milliseconds. */
  meshMs: number;
  readbackMs: number;
};

/** Times each normal is averaged with those of its neighbors. */
const SMOOTHING_PASSES = 3;
/**
 * Voxels read from the neighbors on each side. The chunk's quads need
 * the cells one voxel outside it; their normals need the quads around
 * those cells; and each smoothing pass needs normals one cell further.
 */
const HALO = 2 + SMOOTHING_PASSES;

const CENTER = 13;
const BYTES_PER_VERTEX = 16;
const BYTES_PER_QUAD = 24;

/**
 * Meshes the labels of a chunk on the GPU and reads the mesh back. The
 * meshes of adjacent chunks meet without gaps and without quads in common.
 *
 * A chunk of background alone can still have quads, where a neighbor's
 * labels touch the face they share.
 *
 * @param neighborhood - The chunk and its 26 neighbors.
 */
export function meshLabelChunkOnGpu(
  neighborhood: LabelChunkNeighborhood
): Promise<GpuLabelMesh> {
  if (neighborhood.length !== 27 || !neighborhood[CENTER]) {
    throw new Error("A chunk is meshed with its 26 neighbors");
  }
  if (neighborhood.every((chunk) => !chunk || chunk.words.length === 0)) {
    return Promise.resolve(emptyMesh());
  }
  // One chunk at a time: each takes scratch memory, so many at once could
  // exhaust the GPU.
  const mesh = queue.then(() => meshChunk(neighborhood));
  queue = mesh.catch(() => undefined);
  return mesh;
}

let queue: Promise<unknown> = Promise.resolve();
let compute: Promise<GpuCompute> | null = null;

const emptyMesh = (): GpuLabelMesh => ({
  vertices: new Float32Array(0),
  labels: new Uint32Array(0),
  indices: new Uint32Array(0),
  meshMs: 0,
  readbackMs: 0,
});

async function meshChunk(
  neighborhood: LabelChunkNeighborhood
): Promise<GpuLabelMesh> {
  compute ??= GpuCompute.create(SHADERS);
  compute.catch(() => (compute = null));
  const gpu = await compute;
  const buffers = gpu.buffers();
  const start = performance.now();
  try {
    // The window: the chunk's voxels and the halo's.
    const size = neighborhood[CENTER]!.size;
    const window = size.map((s) => s + 2 * HALO);
    const voxels = window[0] * window[1] * window[2];
    const cells = (window[0] - 1) * (window[1] - 1) * (window[2] - 1);
    const rows = (window[1] - 1) * (window[2] - 1);
    // A neighbor before the chunk owns the edges that cross into it.
    const low = [1, 3, 9].map((step) => (neighborhood[CENTER - step] ? 0 : -1));
    const params = buffers.uniform(48);
    const setParams = (stride: number) =>
      buffers.write(
        params,
        new Int32Array([...window, HALO, ...size, 0, ...low, stride])
      );

    const trees = uploadTrees(buffers, neighborhood);
    const tables = new Uint32Array(256 + 256 * 12);
    tables.set(PATCH_TABLES.count);
    tables.set(PATCH_TABLES.ofEdge, 256);
    const patchTables = buffers.upload(tables);
    const patchCenters = buffers.upload(Float32Array.from(PATCH_TABLES.center));

    // 1. The window's labels.
    const labels = buffers.storage(4 * voxels);
    const perVoxel = dispatchFor(voxels);
    setParams(perVoxel.stride);
    gpu.submit(
      gpu.pass(
        "materialize",
        [params, trees.directory, trees.words, labels],
        perVoxel
      )
    );

    // 2. Count each row's vertices and quads, and read the counts back.
    const perRow = dispatchFor(rows);
    const counts = buffers.storage(16 * rows);
    const countsRead = buffers.readable(16 * rows);
    setParams(perRow.stride);
    const counting = gpu.pass(
      "count",
      [params, labels, patchTables, counts],
      perRow
    );
    counting.copyBufferToBuffer(counts, 0, countsRead, 0, 16 * rows);
    gpu.submit(counting);
    const layout = layoutRows(new Uint32Array(await buffers.read(countsRead)));
    if (layout.ownQuads === 0) return emptyMesh();
    if (layout.vertices >= 2 ** 30) {
      throw new Error("Label mesh has too many vertices");
    }

    // 3, 4. The vertices and quads, each row writing at its offsets.
    const offsets = buffers.upload(layout.offsets);
    const ids = buffers.storage(4 * cells);
    const vertices = buffers.storage(BYTES_PER_VERTEX * layout.vertices);
    const indices = buffers.storage(BYTES_PER_QUAD * layout.quads);
    gpu.submit(
      gpu.pass(
        "vertices",
        [params, labels, patchTables, offsets, patchCenters, ids, vertices],
        perRow
      ),
      gpu.pass(
        "quads",
        [params, labels, patchTables, offsets, ids, indices],
        perRow
      )
    );

    // 5 to 7. Normals, over the halo's vertices and quads too.
    const totals = buffers.uniform(16);
    const setTotals = (vertexCount: number, stride: number) =>
      buffers.write(
        totals,
        new Uint32Array([vertexCount, layout.quads, stride, 0])
      );
    const perVertex = dispatchFor(layout.vertices);
    const perQuad = dispatchFor(layout.quads);
    let sums = buffers.storage(BYTES_PER_VERTEX * layout.vertices);
    let spare = buffers.storage(BYTES_PER_VERTEX * layout.vertices);
    setTotals(layout.vertices, perQuad.stride);
    gpu.submit(gpu.pass("normals", [totals, vertices, sums, indices], perQuad));
    for (let i = 0; i < SMOOTHING_PASSES; i++) {
      setTotals(layout.vertices, perVertex.stride);
      const normalizing = gpu.pass("unitNormals", [totals, sums], perVertex);
      normalizing.copyBufferToBuffer(
        sums,
        0,
        spare,
        0,
        BYTES_PER_VERTEX * layout.vertices
      );
      gpu.submit(normalizing);
      setTotals(layout.vertices, perQuad.stride);
      gpu.submit(
        gpu.pass("spreadNormals", [totals, indices, sums, spare], perQuad)
      );
      [sums, spare] = [spare, sums];
    }

    // 8. The chunk's own vertices and quads, read back.
    const out = {
      vertices: buffers.storage(24 * layout.ownVertices),
      labels: buffers.storage(4 * layout.ownVertices),
    };
    const read = {
      vertices: buffers.readable(24 * layout.ownVertices),
      labels: buffers.readable(4 * layout.ownVertices),
      indices: buffers.readable(BYTES_PER_QUAD * layout.ownQuads),
    };
    const perOwnVertex = dispatchFor(layout.ownVertices);
    setTotals(layout.ownVertices, perOwnVertex.stride);
    const finishing = gpu.pass(
      "finish",
      [totals, vertices, sums, out.vertices, out.labels],
      perOwnVertex
    );
    finishing.copyBufferToBuffer(
      out.vertices,
      0,
      read.vertices,
      0,
      24 * layout.ownVertices
    );
    finishing.copyBufferToBuffer(
      out.labels,
      0,
      read.labels,
      0,
      4 * layout.ownVertices
    );
    finishing.copyBufferToBuffer(
      indices,
      0,
      read.indices,
      0,
      BYTES_PER_QUAD * layout.ownQuads
    );
    gpu.submit(finishing);
    await gpu.done();
    const meshMs = performance.now() - start;
    const [vertexBytes, labelBytes, indexBytes] = await Promise.all([
      buffers.read(read.vertices),
      buffers.read(read.labels),
      buffers.read(read.indices),
    ]);
    return {
      vertices: new Float32Array(vertexBytes),
      labels: new Uint32Array(labelBytes),
      indices: new Uint32Array(indexBytes),
      meshMs,
      readbackMs: performance.now() - start - meshMs,
    };
  } finally {
    buffers.destroy();
  }
}

/**
 * The neighborhood's label trees one after another, and a directory of
 * four words per chunk: where its tree starts, or EMPTY_CHUNK, then its
 * size. A neighbor thinner than the halo counts as background past its
 * far side.
 */
function uploadTrees(
  buffers: GpuBuffers,
  neighborhood: LabelChunkNeighborhood
) {
  const directory = new Uint32Array(27 * 4);
  let length = 0;
  for (const chunk of neighborhood) length += chunk?.words.length ?? 0;
  const words = new Uint32Array(length);
  length = 0;
  neighborhood.forEach((chunk, i) => {
    const present = chunk !== null && chunk.words.length > 0;
    directory[4 * i] = present ? length : EMPTY_CHUNK;
    if (!present) return;
    directory.set(chunk.size, 4 * i + 1);
    words.set(chunk.words, length);
    length += chunk.words.length;
  });
  return { directory: buffers.upload(directory), words: buffers.upload(words) };
}

/**
 * From each row's counts (its own vertices, halo vertices, own quads and
 * halo quads), where each row writes: the chunk's own vertices and quads
 * are numbered first, the halo's after them.
 */
function layoutRows(counts: Uint32Array) {
  const rows = counts.length / 4;
  const totals = [0, 0, 0, 0];
  for (let i = 0; i < counts.length; i++) totals[i % 4] += counts[i];
  const [ownVertices, haloVertices, ownQuads, haloQuads] = totals;
  const offsets = new Uint32Array(counts.length);
  const next = [0, ownVertices, 0, ownQuads];
  for (let row = 0; row < rows; row++) {
    for (let k = 0; k < 4; k++) {
      offsets[4 * row + k] = next[k];
      next[k] += counts[4 * row + k];
    }
  }
  return {
    offsets,
    ownVertices,
    ownQuads,
    vertices: ownVertices + haloVertices,
    quads: ownQuads + haloQuads,
  };
}
