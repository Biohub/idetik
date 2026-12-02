/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Surface nets for a chunk of labels in WebGPU compute.
 *
 * Every label gets its own closed surface, so two touching labels each get
 * a wall and any label can be hidden on its own. A cell (the cube between
 * eight neighboring voxel centers) has one vertex for each separate patch
 * of a label's surface that passes through it, so two sheets in one cell
 * are not pinched together. Normals are the mesh's own, weighted by
 * area, then smoothed.
 *
 * A chunk is meshed together with a few voxels of each of its neighbors,
 * so that the meshes of adjacent chunks meet: every quad of the volume's
 * surface belongs to exactly one chunk, the vertices two chunks both need
 * come out at the same places, and their normals agree.
 *
 *   materialize  one thread per voxel writes the labels out densely
 *   count        one thread per row of cells counts its vertices and quads
 *   (host)       reads the row counts back and turns them into offsets
 *   vertices     writes each cell's vertices and the id of its first one
 *   quads        writes each crossing edge's quads as two triangles each
 *   normals      sums area vectors at vertices, then averages neighbors
 *   finish       writes out the chunk's own vertices
 *
 * Apart from the label format and the patch tables this module has no
 * dependencies, so it can be used on its own.
 */
import type { LabelVec3 } from "./label_tree";
import { PATCH_TABLES } from "./surface_patches";

/** A chunk of labels as a label tree, and its size in voxels. */
export type LabelChunk = { words: Uint32Array; size: LabelVec3 };

/**
 * A chunk and its 26 neighbors, at `(dx + 1) + 3 * ((dy + 1) + 3 * (dz + 1))`
 * for the neighbor `(dx, dy, dz)` chunks away, so the chunk itself is at
 * 13. `null` where the volume ends.
 */
export type LabelChunkNeighborhood = readonly (LabelChunk | null)[];

/**
 * Times each normal is averaged with those of its neighbors, which evens
 * out shading without moving the surface.
 */
const NORMAL_SMOOTHING_PASSES = 3;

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

/** Whether this browser can mesh on the GPU. */
export function gpuLabelMeshingAvailable() {
  return typeof navigator !== "undefined" && "gpu" in navigator;
}

const EMPTY_CHUNK = 0xffffffff;

const common = /* wgsl */ `
  struct Params {
    // The voxels meshed along each axis: the chunk's and \`halo\` more on
    // each side.
    window: vec3<u32>,
    halo: u32,
    size: vec3<u32>,
    pad: u32,
    // The first voxel along each axis whose edge to the next voxel is the
    // chunk's: 0, or -1 where the volume starts.
    low: vec3<i32>,
    // Threads per row of the dispatch, which is two-dimensional so that
    // it can hold more threads than one dimension allows.
    stride: u32,
  }
  @group(0) @binding(0) var<uniform> params: Params;
  fn labelIndex(vx: u32, vy: u32, vz: u32) -> u32 {
    return vx + params.window.x * (vy + params.window.y * vz);
  }
  fn cellIndex(ci: u32, cj: u32, cl: u32) -> u32 {
    return ci + (params.window.x - 1u) * (cj + (params.window.y - 1u) * cl);
  }
`;

// Reads a voxel's label from its chunk's label tree (see label_tree.ts).
// Written without an early \`return\` inside the loop, which gave wrong
// results on Metal.
const materialize = /* wgsl */ `
  ${common}
  // Per chunk of the neighborhood: where its words start, and its size.
  @group(0) @binding(1) var<storage, read> chunks: array<u32>;
  @group(0) @binding(2) var<storage, read> tree: array<u32>;
  @group(0) @binding(3) var<storage, read_write> labels: array<u32>;
  fn blockLabel(base: u32, reference: u32, cell: u32) -> u32 {
    let code = reference & 7u;
    let at = base + (reference >> 3u);
    var label = 0u;
    if (code == 0u) {
      label = tree[at];
    } else if (code == 4u) {
      label = tree[at + cell];
    } else if (code != 7u) {
      let bits = 1u << (code - 1u);
      let bit = cell * bits;
      let index = (tree[at + (bit >> 5u)] >> (bit & 31u)) & ((1u << bits) - 1u);
      label = tree[at + 2u * bits + index];
    }
    return label;
  }
  fn treeLabel(base: u32, levels: u32, p: vec3<u32>) -> u32 {
    var node = base;
    var label = 0u;
    var found = false;
    for (var level = levels; level >= 2u; level--) {
      if (!found) {
        let shift = 2u * (level - 1u);
        let child = ((p.x >> shift) & 3u) | (((p.y >> shift) & 3u) << 2u) | (((p.z >> shift) & 3u) << 4u);
        let low = tree[node];
        let high = tree[node + 1u];
        var mixed = false;
        var rank = 0u;
        if (child < 32u) {
          mixed = ((low >> child) & 1u) == 1u;
          rank = countOneBits(low & ((1u << child) - 1u));
        } else {
          mixed = ((high >> (child - 32u)) & 1u) == 1u;
          rank = countOneBits(low) + countOneBits(high & ((1u << (child - 32u)) - 1u));
        }
        if (!mixed) {
          label = blockLabel(base, tree[node + 3u], child);
          found = true;
        } else if (level == 2u) {
          let cell = (p.x & 3u) | ((p.y & 3u) << 2u) | ((p.z & 3u) << 4u);
          label = blockLabel(base, tree[base + tree[node + 2u] + rank], cell);
          found = true;
        } else {
          node = base + tree[node + 2u] + 4u * rank;
        }
      }
    }
    return label;
  }
  @compute @workgroup_size(64)
  fn main(@builtin(global_invocation_id) id: vec3<u32>) {
    let r = id.x + id.y * params.stride;
    let w = params.window;
    if (r >= w.x * w.y * w.z) { return; }
    let v = vec3<i32>(vec3<u32>(r % w.x, (r / w.x) % w.y, r / (w.x * w.y))) - i32(params.halo);
    let size = vec3<i32>(params.size);
    // Which chunk of the neighborhood the voxel is in.
    let n = vec3<u32>(1u) + vec3<u32>(v >= size) - vec3<u32>(v < vec3<i32>(0));
    let chunk = 4u * (n.x + 3u * (n.y + 3u * n.z));
    let base = chunks[chunk];
    let extent = vec3<i32>(vec3<u32>(chunks[chunk + 1u], chunks[chunk + 2u], chunks[chunk + 3u]));
    let local = v + select(vec3<i32>(0), extent, v < vec3<i32>(0)) - select(vec3<i32>(0), size, v >= size);
    var label = 0u;
    if (base != ${EMPTY_CHUNK}u && all(local >= vec3<i32>(0)) && all(local < extent)) {
      // The tree's root covers a cube of 4^levels voxels a side.
      let most = max(extent.x, max(extent.y, extent.z));
      var levels = 2u;
      var reach = 16;
      for (var i = 0; i < 8; i++) {
        if (reach < most) {
          levels++;
          reach *= 4;
        }
      }
      label = treeLabel(base, levels, vec3<u32>(local));
    }
    labels[r] = label;
  }
`;

// The walk over one row of cells, shared by three passes. A cell's corners
// are numbered dx | dy << 1 | dz << 2, and its vertices are those of its
// labels in corner order, a vertex per patch. \`tables\` holds the number
// of patches of each corner configuration, then the patch crossing each
// of its twelve edges.
//
// Cells and quads are the chunk's own or its neighbors'. The neighbors'
// are made so that normals come out the same in both chunks, and are
// numbered after the chunk's own so they can be left out at the end.
const walk = (bindings: string, body: string, tail = "") => /* wgsl */ `
  ${common}
  @group(0) @binding(1) var<storage, read> labels: array<u32>;
  @group(0) @binding(2) var<storage, read> tables: array<u32>;
  ${bindings}
  @compute @workgroup_size(64)
  fn main(@builtin(global_invocation_id) id: vec3<u32>) {
    let rowsY = params.window.y - 1u;
    let r = id.x + id.y * params.stride;
    if (r >= rowsY * (params.window.z - 1u)) { return; }
    let cj = r % rowsY;
    let cl = r / rowsY;
    // Vertices and quads so far in the row: own, then neighbors'.
    var nvo = 0u;
    var nvh = 0u;
    var nqo = 0u;
    var nqh = 0u;
    let r0 = labelIndex(0u, cj, cl);
    let r2 = labelIndex(0u, cj + 1u, cl);
    let r4 = labelIndex(0u, cj, cl + 1u);
    let r6 = labelIndex(0u, cj + 1u, cl + 1u);
    var c: array<u32, 8>;
    c[1] = labels[r0];
    c[3] = labels[r2];
    c[5] = labels[r4];
    c[7] = labels[r6];
    for (var ci = 0u; ci < params.window.x - 1u; ci++) {
      c[0] = c[1];
      c[2] = c[3];
      c[4] = c[5];
      c[6] = c[7];
      c[1] = labels[r0 + ci + 1u];
      c[3] = labels[r2 + ci + 1u];
      c[5] = labels[r4 + ci + 1u];
      c[7] = labels[r6 + ci + 1u];
      let l0 = c[0];
      if (c[1] == l0 && c[2] == l0 && c[3] == l0 && c[4] == l0 &&
          c[5] == l0 && c[6] == l0 && c[7] == l0) { continue; }
      // The cell's place in the window, and counted from the chunk's
      // first voxel.
      var place = array<u32, 3>(ci, cj, cl);
      var cc = array<i32, 3>(
        i32(ci) - i32(params.halo), i32(cj) - i32(params.halo), i32(cl) - i32(params.halo));
      var size = array<i32, 3>(i32(params.size.x), i32(params.size.y), i32(params.size.z));
      var low = array<i32, 3>(params.low.x, params.low.y, params.low.z);
      // The chunk's quads use the vertices of cells -1 to size - 1.
      let own = cc[0] >= -1 && cc[0] < size[0] && cc[1] >= -1 && cc[1] < size[1] &&
          cc[2] >= -1 && cc[2] < size[2];
      // The vertices and quads this cell adds.
      var cv = 0u;
      var cqo = 0u;
      var cqh = 0u;
      ${body}
      if (own) { nvo += cv; } else { nvh += cv; }
      nqo += cqo;
      nqh += cqh;
    }
    ${tail}
  }
`;

// For each label of the cell, at the first corner it is at: \`label\`, and
// \`cfg\`, the corners it is at. Written without \`continue\` or an early
// \`return\`, which gave wrong results inside these loops on Metal.
const eachLabel = (inner: string) => /* wgsl */ `
  for (var m = 0u; m < 8u; m++) {
    let label = c[m];
    var fresh = label != 0u;
    var cfg = 0u;
    for (var n = 0u; n < 8u; n++) {
      if (c[n] == label) {
        cfg |= 1u << n;
        if (n < m) { fresh = false; }
      }
    }
    if (fresh) {
      ${inner}
    }
  }
`;

// The three edges leaving corner 0 are the cell's own. Each one whose ends
// differ gets a quad in the surface of each label at its ends: \`e\` is the
// edge, \`label\` the label, \`near\` whether it is at corner 0, and
// \`mine\` whether the quad is the chunk's. Edges at the low faces of the
// window are left out, since their quads need cells outside it.
const eachQuad = (inner: string) => /* wgsl */ `
  for (var e = 0u; e < 3u; e++) {
    let other = c[1u << e];
    let u = (e + 1u) % 3u;
    let w = (e + 2u) % 3u;
    if (other != l0 && place[u] > 0u && place[w] > 0u) {
      // An edge is the chunk's when the voxel it leaves is.
      let mine = cc[e] >= low[e] && cc[e] < size[e] &&
          cc[u] >= 0 && cc[u] < size[u] && cc[w] >= 0 && cc[w] < size[w];
      for (var side = 0u; side < 2u; side++) {
        let near = side == 0u;
        let label = select(other, l0, near);
        if (label != 0u) {
          ${inner}
        }
      }
    }
  }
`;

const count = walk(
  /* wgsl */ `@group(0) @binding(3) var<storage, read_write> counts: array<u32>;`,
  /* wgsl */ `
    ${eachLabel(`cv += tables[cfg];`)}
    ${eachQuad(`if (mine) { cqo++; } else { cqh++; }`)}
  `,
  /* wgsl */ `
    counts[4u * r] = nvo;
    counts[4u * r + 1u] = nvh;
    counts[4u * r + 2u] = nqo;
    counts[4u * r + 3u] = nqh;
  `
);

const vertices = walk(
  /* wgsl */ `
    @group(0) @binding(3) var<storage, read> offsets: array<u32>;
    @group(0) @binding(4) var<storage, read> centers: array<f32>;
    @group(0) @binding(5) var<storage, read_write> ids: array<u32>;
    @group(0) @binding(6) var<storage, read_write> out: array<u32>;
  `,
  /* wgsl */ `
    let first = select(offsets[4u * r + 1u] + nvh, offsets[4u * r] + nvo, own);
    var cellLabels = 0u;
    let cell = vec3<f32>(f32(cc[0]), f32(cc[1]), f32(cc[2]));
    ${eachLabel(/* wgsl */ `
      cellLabels++;
      for (var p = 0u; p < tables[cfg]; p++) {
        // Each patch's vertex is at the mean of the midpoints of its edges.
        let middle = 12u * cfg + 3u * p;
        let position = cell + vec3<f32>(centers[middle], centers[middle + 1u], centers[middle + 2u]);
        let v = 4u * (first + cv);
        out[v] = bitcast<u32>(position.x);
        out[v + 1u] = bitcast<u32>(position.y);
        out[v + 2u] = bitcast<u32>(position.z);
        out[v + 3u] = label;
        cv++;
      }
    `)}
    // The top two bits say how to find a label's vertex in the cell
    // without reading its labels again: 1, it has one vertex; 2, it has
    // two labels with one vertex each.
    var simple = 0u;
    if (cv == 1u) { simple = 1u; }
    if (cv == 2u && cellLabels == 2u) { simple = 2u; }
    ids[cellIndex(ci, cj, cl)] = first | (simple << 30u);
  `
);

const quads = walk(
  /* wgsl */ `
    @group(0) @binding(3) var<storage, read> offsets: array<u32>;
    @group(0) @binding(4) var<storage, read> ids: array<u32>;
    @group(0) @binding(5) var<storage, read_write> out: array<u32>;
    // The vertex of the patch of a label's surface that crosses edge e of
    // a cell: the cell's first vertex, plus the patches of the labels
    // before this one, plus the patch's number.
    fn vertexAt(ci: u32, cj: u32, cl: u32, want: u32, e: u32) -> u32 {
      let entry = ids[cellIndex(ci, cj, cl)];
      let simple = entry >> 30u;
      var vertex = entry & 0x3fffffffu;
      if (simple == 2u) {
        // The second vertex is that of the label that comes second.
        var m = 0u;
        var firstLabel = 0u;
        while (m < 8u && firstLabel == 0u) {
          firstLabel = labels[labelIndex(ci + (m & 1u), cj + ((m >> 1u) & 1u), cl + (m >> 2u))];
          m++;
        }
        if (firstLabel != want) { vertex++; }
      }
      if (simple == 0u) {
        var c: array<u32, 8>;
        for (var m = 0u; m < 8u; m++) {
          c[m] = labels[labelIndex(ci + (m & 1u), cj + ((m >> 1u) & 1u), cl + (m >> 2u))];
        }
        var before = 0u;
        var found = false;
        ${eachLabel(/* wgsl */ `
          if (!found) {
            if (label == want) {
              vertex += before + tables[256u + 12u * cfg + e];
              found = true;
            }
            before += tables[cfg];
          }
        `)}
      }
      return vertex;
    }
  `,
  eachQuad(/* wgsl */ `
    // The four cells around the edge, counterclockwise seen from its far
    // end, each with the number the edge has in it.
    var a: u32;
    var b: u32;
    var d: u32;
    var across: u32;
    if (e == 0u) {
      a = vertexAt(ci, cj, cl, label, 0u);
      b = vertexAt(ci, cj - 1u, cl, label, 1u);
      across = vertexAt(ci, cj - 1u, cl - 1u, label, 3u);
      d = vertexAt(ci, cj, cl - 1u, label, 2u);
    } else if (e == 1u) {
      a = vertexAt(ci, cj, cl, label, 4u);
      b = vertexAt(ci, cj, cl - 1u, label, 6u);
      across = vertexAt(ci - 1u, cj, cl - 1u, label, 7u);
      d = vertexAt(ci - 1u, cj, cl, label, 5u);
    } else {
      a = vertexAt(ci, cj, cl, label, 8u);
      b = vertexAt(ci - 1u, cj, cl, label, 9u);
      across = vertexAt(ci - 1u, cj - 1u, cl, label, 11u);
      d = vertexAt(ci, cj - 1u, cl, label, 10u);
    }
    var q: u32;
    if (mine) {
      q = 6u * (offsets[4u * r + 2u] + nqo + cqo);
      cqo++;
    } else {
      q = 6u * (offsets[4u * r + 3u] + nqh + cqh);
      cqh++;
    }
    // Facing out of the label, which is at the edge's near end or its far.
    out[q] = a;
    out[q + 1u] = select(d, b, near);
    out[q + 2u] = across;
    // Both triangles end on a corner of the diagonal they share, which
    // lets a shader tell which diagonal of the quad that is.
    out[q + 3u] = across;
    out[q + 4u] = select(b, d, near);
    out[q + 5u] = a;
  `)
);

// The passes over the mesh. A vertex is four words: its position as three
// floats and its label. A quad is six indices, a b c, c d a.
const whole = /* wgsl */ `
  struct Whole {
    vertexCount: u32,
    quadCount: u32,
    stride: u32,
    pad: u32,
  }
  @group(0) @binding(0) var<uniform> whole: Whole;
`;
const wholeVertices = /* wgsl */ `
  ${whole}
  @group(0) @binding(1) var<storage, read> vertices: array<u32>;
  @group(0) @binding(2) var<storage, read_write> sums: array<atomic<i32>>;
  fn position(v: u32) -> vec3<f32> {
    return vec3<f32>(
      bitcast<f32>(vertices[4u * v]),
      bitcast<f32>(vertices[4u * v + 1u]),
      bitcast<f32>(vertices[4u * v + 2u]));
  }
`;

// Sums are kept as integers, so that the order threads add in does not
// change them.
const normals = /* wgsl */ `
  ${wholeVertices}
  @group(0) @binding(3) var<storage, read> indices: array<u32>;
  fn add(v: u32, amount: vec3<i32>) {
    atomicAdd(&sums[4u * v], amount.x);
    atomicAdd(&sums[4u * v + 1u], amount.y);
    atomicAdd(&sums[4u * v + 2u], amount.z);
  }
  @compute @workgroup_size(64)
  fn main(@builtin(global_invocation_id) id: vec3<u32>) {
    let q = id.x + id.y * whole.stride;
    if (q >= whole.quadCount) { return; }
    let a = indices[6u * q];
    let b = indices[6u * q + 1u];
    let c = indices[6u * q + 2u];
    let d = indices[6u * q + 4u];
    let pa = position(a);
    let pc = position(c);
    // Each triangle's area vector goes to its three vertices.
    let first = vec3<i32>(round(cross(position(b) - pa, pc - pa) * 4096.0));
    let second = vec3<i32>(round(cross(pc - pa, position(d) - pa) * 4096.0));
    add(a, first + second);
    add(b, first);
    add(c, first + second);
    add(d, second);
  }
`;

// Each normal becomes a vector of length 1024, ready to be averaged.
const unitNormals = /* wgsl */ `
  ${whole}
  @group(0) @binding(1) var<storage, read_write> sums: array<atomic<i32>>;
  @compute @workgroup_size(64)
  fn main(@builtin(global_invocation_id) id: vec3<u32>) {
    let v = id.x + id.y * whole.stride;
    if (v >= whole.vertexCount) { return; }
    let n = vec3<f32>(vec3<i32>(
      atomicLoad(&sums[4u * v]),
      atomicLoad(&sums[4u * v + 1u]),
      atomicLoad(&sums[4u * v + 2u])));
    let size = length(n);
    var unit = vec3<i32>(0);
    if (size > 0.0) { unit = vec3<i32>(round(n * (1024.0 / size))); }
    atomicStore(&sums[4u * v], unit.x);
    atomicStore(&sums[4u * v + 1u], unit.y);
    atomicStore(&sums[4u * v + 2u], unit.z);
  }
`;

// Adds to each vertex's normal those of the two vertices it shares an
// edge of each quad with. \`into\` starts as a copy of \`source\`.
const spreadNormals = /* wgsl */ `
  ${whole}
  @group(0) @binding(1) var<storage, read> indices: array<u32>;
  @group(0) @binding(2) var<storage, read_write> source: array<atomic<i32>>;
  @group(0) @binding(3) var<storage, read_write> into: array<atomic<i32>>;
  fn give(to: u32, v: u32) {
    atomicAdd(&into[4u * to], atomicLoad(&source[4u * v]));
    atomicAdd(&into[4u * to + 1u], atomicLoad(&source[4u * v + 1u]));
    atomicAdd(&into[4u * to + 2u], atomicLoad(&source[4u * v + 2u]));
  }
  @compute @workgroup_size(64)
  fn main(@builtin(global_invocation_id) id: vec3<u32>) {
    let q = id.x + id.y * whole.stride;
    if (q >= whole.quadCount) { return; }
    var v = array<u32, 4>(indices[6u * q], indices[6u * q + 1u], indices[6u * q + 2u], indices[6u * q + 4u]);
    for (var k = 0u; k < 4u; k++) {
      let a = v[k];
      let b = v[(k + 1u) & 3u];
      give(a, b);
      give(b, a);
    }
  }
`;

// Writes out the chunk's own vertices, which come first.
const finish = /* wgsl */ `
  ${wholeVertices}
  @group(0) @binding(3) var<storage, read_write> out: array<f32>;
  @group(0) @binding(4) var<storage, read_write> outLabels: array<u32>;
  @compute @workgroup_size(64)
  fn main(@builtin(global_invocation_id) id: vec3<u32>) {
    let v = id.x + id.y * whole.stride;
    if (v >= whole.vertexCount) { return; }
    let n = vec3<f32>(vec3<i32>(
      atomicLoad(&sums[4u * v]),
      atomicLoad(&sums[4u * v + 1u]),
      atomicLoad(&sums[4u * v + 2u])));
    let size = length(n);
    var normal = vec3<f32>(0.0, 0.0, 1.0);
    if (size > 0.0) { normal = n / size; }
    let p = position(v);
    out[6u * v] = p.x;
    out[6u * v + 1u] = p.y;
    out[6u * v + 2u] = p.z;
    out[6u * v + 3u] = normal.x;
    out[6u * v + 4u] = normal.y;
    out[6u * v + 5u] = normal.z;
    outLabels[v] = vertices[4u * v + 3u];
  }
`;

type Gpu = {
  device: any;
  pipelines: Record<string, any>;
  limit: number;
};
let gpu: Promise<Gpu> | null = null;

function getGpu(): Promise<Gpu> {
  gpu ??= (async () => {
    const adapter = await (navigator as any).gpu?.requestAdapter({
      powerPreference: "high-performance",
    });
    if (!adapter) throw new Error("WebGPU is not available");
    const device = await adapter.requestDevice({
      requiredLimits: {
        maxBufferSize: adapter.limits.maxBufferSize,
        maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
      },
    });
    device.lost.then(() => (gpu = null));
    const modules: any[] = [];
    const pipeline = (code: string) => {
      const module = device.createShaderModule({ code });
      modules.push(module);
      return device.createComputePipeline({
        layout: "auto",
        compute: { module, entryPoint: "main" },
      });
    };
    const pipelines = {
      materialize: pipeline(materialize),
      count: pipeline(count),
      vertices: pipeline(vertices),
      quads: pipeline(quads),
      normals: pipeline(normals),
      unitNormals: pipeline(unitNormals),
      spreadNormals: pipeline(spreadNormals),
      finish: pipeline(finish),
    };
    // A shader that fails to compile would otherwise only write nothing.
    for (const module of modules) {
      const info = await module.getCompilationInfo();
      const error = info.messages.find((m: any) => m.type === "error");
      if (error) throw new Error(`Label mesher shader: ${error.message}`);
    }
    return {
      device,
      pipelines,
      limit: Math.min(
        device.limits.maxBufferSize,
        device.limits.maxStorageBufferBindingSize
      ),
    };
  })();
  gpu.catch(() => (gpu = null));
  return gpu;
}

// A dispatch of at least `threads` threads of 64 to a group, over two
// dimensions, and the threads per row that the shader needs to number them.
function dispatchSize(threads: number) {
  const groups = Math.max(1, Math.ceil(threads / 64));
  const x = Math.min(groups, 32768);
  return { x, y: Math.ceil(groups / x), stride: 64 * x };
}

const emptyMesh = (): GpuLabelMesh => ({
  vertices: new Float32Array(0),
  labels: new Uint32Array(0),
  indices: new Uint32Array(0),
  meshMs: 0,
  readbackMs: 0,
});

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
  if (neighborhood.length !== 27 || !neighborhood[13]) {
    throw new Error("A chunk is meshed with its 26 neighbors");
  }
  if (neighborhood.every((chunk) => !chunk || chunk.words.length === 0)) {
    return Promise.resolve(emptyMesh());
  }
  // One chunk at a time: each takes scratch memory, so many at once could
  // exhaust the GPU.
  const mesh = queue.then(() => meshNow(neighborhood));
  queue = mesh.catch(() => undefined);
  return mesh;
}

let queue: Promise<unknown> = Promise.resolve();

async function meshNow(
  neighborhood: LabelChunkNeighborhood
): Promise<GpuLabelMesh> {
  const { device, pipelines, limit } = await getGpu();
  const usage = (globalThis as any).GPUBufferUsage;
  const STORAGE = usage.STORAGE | usage.COPY_DST | usage.COPY_SRC;
  const READ = usage.MAP_READ | usage.COPY_DST;
  const start = performance.now();

  const live = new Set<any>();
  const create = (bytes: number, flags: number = STORAGE) => {
    const size = Math.max(4, Math.ceil(bytes / 4) * 4);
    if (size > limit) {
      throw new Error(
        `Label mesh needs a ${Math.round(size / 1e6)} MB buffer; this GPU allows ${Math.round(limit / 1e6)} MB`
      );
    }
    const buffer = device.createBuffer({ size, usage: flags });
    live.add(buffer);
    return buffer;
  };
  const upload = (data: Uint32Array | Float32Array) => {
    const buffer = create(data.byteLength);
    device.queue.writeBuffer(buffer, 0, data);
    return buffer;
  };
  const run = (
    pipe: any,
    buffers: any[],
    dispatch: { x: number; y: number }
  ) => {
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipe);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: pipe.getBindGroupLayout(0),
        entries: buffers.map((buffer, binding) => ({
          binding,
          resource: { buffer },
        })),
      })
    );
    pass.dispatchWorkgroups(dispatch.x, dispatch.y);
    pass.end();
    return encoder;
  };

  try {
    // The chunk's quads need the cells one voxel below it. Their normals
    // need the quads around those, and each smoothing pass the normals
    // one cell further out.
    const halo = 2 + NORMAL_SMOOTHING_PASSES;
    const size = neighborhood[13]!.size;
    const window = size.map((s) => s + 2 * halo);
    const voxels = window[0] * window[1] * window[2];
    const cells = (window[0] - 1) * (window[1] - 1) * (window[2] - 1);
    const rows = (window[1] - 1) * (window[2] - 1);

    // The neighborhood's words one chunk after another, and where each
    // starts. Neighbors thinner than the halo count as background past
    // their far side.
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
    const tables = new Uint32Array(256 + 256 * 12);
    tables.set(PATCH_TABLES.count);
    tables.set(PATCH_TABLES.ofEdge, 256);

    const buffers = {
      params: create(48, usage.UNIFORM | usage.COPY_DST),
      directory: upload(directory),
      words: upload(words),
      tables: upload(tables),
      centers: upload(Float32Array.from(PATCH_TABLES.center)),
      labels: create(4 * voxels),
      ids: create(4 * cells),
      counts: create(16 * rows),
      offsets: create(16 * rows),
      staging: create(16 * rows, READ),
    };
    // A neighbor before the chunk owns the edges that cross into it.
    const low = [1, 3, 9].map((step) => (neighborhood[13 - step] ? 0 : -1));
    const params = (stride: number) =>
      device.queue.writeBuffer(
        buffers.params,
        0,
        new Int32Array([...window, halo, ...size, 0, ...low, stride])
      );

    const voxelDispatch = dispatchSize(voxels);
    const rowDispatch = dispatchSize(rows);
    params(voxelDispatch.stride);
    device.queue.submit([
      run(
        pipelines.materialize,
        [buffers.params, buffers.directory, buffers.words, buffers.labels],
        voxelDispatch
      ).finish(),
    ]);
    params(rowDispatch.stride);
    let encoder = run(
      pipelines.count,
      [buffers.params, buffers.labels, buffers.tables, buffers.counts],
      rowDispatch
    );
    encoder.copyBufferToBuffer(
      buffers.counts,
      0,
      buffers.staging,
      0,
      16 * rows
    );
    device.queue.submit([encoder.finish()]);
    await buffers.staging.mapAsync(1);
    const counts = new Uint32Array(buffers.staging.getMappedRange());
    // Each row's first vertex and quad: the chunk's own are numbered
    // first, the neighbors' after them.
    const totals = [0, 0, 0, 0];
    for (let r = 0; r < rows; r++) {
      for (let k = 0; k < 4; k++) totals[k] += counts[4 * r + k];
    }
    const [ownVertices, , ownQuads] = totals;
    const vertexCount = totals[0] + totals[1];
    const quadCount = totals[2] + totals[3];
    const offsets = new Uint32Array(4 * rows);
    const next = [0, ownVertices, 0, ownQuads];
    for (let r = 0; r < rows; r++) {
      for (let k = 0; k < 4; k++) {
        offsets[4 * r + k] = next[k];
        next[k] += counts[4 * r + k];
      }
    }
    buffers.staging.unmap();
    if (ownQuads === 0) return emptyMesh();
    if (vertexCount >= 2 ** 30) {
      throw new Error("Label mesh has too many vertices");
    }
    device.queue.writeBuffer(buffers.offsets, 0, offsets);

    const mesh = {
      vertices: create(16 * vertexCount),
      indices: create(24 * quadCount),
      sums: create(16 * vertexCount),
      whole: create(16, usage.UNIFORM | usage.COPY_DST),
    };
    device.queue.submit([
      run(
        pipelines.vertices,
        [
          buffers.params,
          buffers.labels,
          buffers.tables,
          buffers.offsets,
          buffers.centers,
          buffers.ids,
          mesh.vertices,
        ],
        rowDispatch
      ).finish(),
      run(
        pipelines.quads,
        [
          buffers.params,
          buffers.labels,
          buffers.tables,
          buffers.offsets,
          buffers.ids,
          mesh.indices,
        ],
        rowDispatch
      ).finish(),
    ]);

    const setWhole = (vertices: number, stride: number) => {
      device.queue.writeBuffer(
        mesh.whole,
        0,
        new Uint32Array([vertices, quadCount, stride, 0])
      );
    };
    const vertexDispatch = dispatchSize(vertexCount);
    const quadDispatch = dispatchSize(quadCount);
    setWhole(vertexCount, quadDispatch.stride);
    device.queue.submit([
      run(
        pipelines.normals,
        [mesh.whole, mesh.vertices, mesh.sums, mesh.indices],
        quadDispatch
      ).finish(),
    ]);
    // Each pass adds the neighbors' unit normals to every vertex's own.
    let sums = mesh.sums;
    let other = create(16 * vertexCount);
    for (let i = 0; i < NORMAL_SMOOTHING_PASSES; i++) {
      setWhole(vertexCount, vertexDispatch.stride);
      encoder = run(pipelines.unitNormals, [mesh.whole, sums], vertexDispatch);
      encoder.copyBufferToBuffer(sums, 0, other, 0, 16 * vertexCount);
      device.queue.submit([encoder.finish()]);
      setWhole(vertexCount, quadDispatch.stride);
      device.queue.submit([
        run(
          pipelines.spreadNormals,
          [mesh.whole, mesh.indices, sums, other],
          quadDispatch
        ).finish(),
      ]);
      [sums, other] = [other, sums];
    }

    const out = {
      vertices: create(24 * ownVertices),
      labels: create(4 * ownVertices),
      stagedVertices: create(24 * ownVertices, READ),
      stagedLabels: create(4 * ownVertices, READ),
      stagedIndices: create(24 * ownQuads, READ),
    };
    const ownDispatch = dispatchSize(ownVertices);
    setWhole(ownVertices, ownDispatch.stride);
    encoder = run(
      pipelines.finish,
      [mesh.whole, mesh.vertices, sums, out.vertices, out.labels],
      ownDispatch
    );
    encoder.copyBufferToBuffer(
      out.vertices,
      0,
      out.stagedVertices,
      0,
      24 * ownVertices
    );
    encoder.copyBufferToBuffer(
      out.labels,
      0,
      out.stagedLabels,
      0,
      4 * ownVertices
    );
    encoder.copyBufferToBuffer(
      mesh.indices,
      0,
      out.stagedIndices,
      0,
      24 * ownQuads
    );
    device.queue.submit([encoder.finish()]);
    await device.queue.onSubmittedWorkDone();
    const meshMs = performance.now() - start;
    await Promise.all([
      out.stagedVertices.mapAsync(1),
      out.stagedLabels.mapAsync(1),
      out.stagedIndices.mapAsync(1),
    ]);
    return {
      vertices: new Float32Array(out.stagedVertices.getMappedRange().slice(0)),
      labels: new Uint32Array(out.stagedLabels.getMappedRange().slice(0)),
      indices: new Uint32Array(out.stagedIndices.getMappedRange().slice(0)),
      meshMs,
      readbackMs: performance.now() - start - meshMs,
    };
  } finally {
    for (const buffer of live) buffer.destroy();
  }
}
