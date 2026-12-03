/**
 * The compute shaders of the GPU label mesher, in the order they run. See
 * gpu_label_mesher.ts for what the mesher does and the words used here.
 *
 * Two things shape how they are written:
 *
 * - A pass that emits a variable number of things (vertices, quads) per
 *   thread cannot know where to write. So one pass counts, the host turns
 *   the counts into offsets, and later passes repeat the same walk and
 *   write at their offsets. The walk is one piece of text shared by those
 *   passes ({@link walk}), with a hole for what each does per cell.
 * - On Metal, `continue` and an early `return` inside nested loops of a
 *   helper function silently gave wrong results. Loops in helper
 *   functions are therefore written with flags and `if`s.
 */

/** A neighborhood chunk with no labels, in the chunk directory. */
export const EMPTY_CHUNK = 0xffffffff;

// ---------------------------------------------------------------------------
// Shared by the passes over the window
// ---------------------------------------------------------------------------

const windowParams = /* wgsl */ `
  struct Params {
    // The voxels meshed along each axis: the chunk's and \`halo\` more on
    // each side.
    window: vec3<u32>,
    halo: u32,
    // The chunk's own size in voxels.
    size: vec3<u32>,
    pad: u32,
    // The first voxel along each axis whose edge to the next voxel is the
    // chunk's: 0, or -1 where the volume starts and there is no neighbor
    // to own it.
    low: vec3<i32>,
    // Threads per row of the dispatch, which is two-dimensional so that
    // it can hold more threads than one dimension allows.
    stride: u32,
  }
  @group(0) @binding(0) var<uniform> params: Params;

  // Voxels and cells are addressed by their place in the window. Cell
  // (i, j, k) is the cube between voxels (i, j, k) and (i+1, j+1, k+1).
  fn labelIndex(i: u32, j: u32, k: u32) -> u32 {
    return i + params.window.x * (j + params.window.y * k);
  }
  fn cellIndex(i: u32, j: u32, k: u32) -> u32 {
    return i + (params.window.x - 1u) * (j + (params.window.y - 1u) * k);
  }
`;

// ---------------------------------------------------------------------------
// Pass 1: materialize. One thread per voxel of the window.
//   reads   chunks (the neighborhood's directory), tree (its label trees)
//   writes  labels (the window's labels, densely)
// ---------------------------------------------------------------------------

const materialize = /* wgsl */ `
  ${windowParams}
  // Per chunk of the neighborhood: where its tree starts in \`tree\`, or
  // EMPTY_CHUNK, then its size.
  @group(0) @binding(1) var<storage, read> chunks: array<u32>;
  @group(0) @binding(2) var<storage, read> tree: array<u32>;
  @group(0) @binding(3) var<storage, read_write> labels: array<u32>;

  // The lookup of label_tree.ts: a block's label for one of its 64 cells.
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

  // The lookup of label_tree.ts: the label at a voxel of a chunk.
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
        var before = 0u;
        if (child < 32u) {
          mixed = ((low >> child) & 1u) == 1u;
          before = countOneBits(low & ((1u << child) - 1u));
        } else {
          mixed = ((high >> (child - 32u)) & 1u) == 1u;
          before = countOneBits(low) + countOneBits(high & ((1u << (child - 32u)) - 1u));
        }
        if (!mixed) {
          label = blockLabel(base, tree[node + 3u], child);
          found = true;
        } else if (level == 2u) {
          let cell = (p.x & 3u) | ((p.y & 3u) << 2u) | ((p.z & 3u) << 4u);
          label = blockLabel(base, tree[base + tree[node + 2u] + before], cell);
          found = true;
        } else {
          node = base + tree[node + 2u] + 4u * before;
        }
      }
    }
    return label;
  }

  @compute @workgroup_size(64)
  fn main(@builtin(global_invocation_id) id: vec3<u32>) {
    let thread = id.x + id.y * params.stride;
    let w = params.window;
    if (thread >= w.x * w.y * w.z) { return; }

    // The voxel, counted from the chunk's first voxel: negative, or past
    // the chunk's size, where it is in a neighbor.
    let v = vec3<i32>(vec3<u32>(thread % w.x, (thread / w.x) % w.y, thread / (w.x * w.y))) - i32(params.halo);
    let size = vec3<i32>(params.size);

    // Which chunk of the 3 x 3 x 3 neighborhood that is, and the voxel
    // counted from that chunk's first voxel.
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
    labels[thread] = label;
  }
`;

// ---------------------------------------------------------------------------
// The walk shared by passes 2 to 4. One thread per row of cells along x.
// ---------------------------------------------------------------------------

/**
 * Visits every cell of a row that has more than one label among its eight
 * corners, and runs `perCell` there. In scope for `perCell`:
 *
 *   row            the row's number, which is also the thread's
 *   ci, cj, ck     the cell's place in the window
 *   corner[8]      the labels at its corners, numbered dx | dy << 1 | dz << 2
 *   place[3]       ci, cj, ck as an array
 *   cell[3]        the cell counted from the chunk's first voxel
 *   size[3], low[3]  from the params
 *   ownCell        whether the chunk's own quads can use its vertices
 *   ownV, haloV    the row's vertices so far: the chunk's own, the halo's
 *   ownQ, haloQ    the row's quads so far, likewise
 *
 * `perCell` adds what the cell makes to `cellV`, `cellOwnQ` and
 * `cellHaloQ`. `afterRow` runs once at the end.
 *
 * `tables` holds, for each of the 256 sets of corners a label can be at,
 * the number of patches of its surface in the cell, and then for each of
 * the cell's twelve edges the patch that crosses it (surface_patches.ts).
 */
const walk = (bindings: string, perCell: string, afterRow = "") => /* wgsl */ `
  ${windowParams}
  @group(0) @binding(1) var<storage, read> labels: array<u32>;
  @group(0) @binding(2) var<storage, read> tables: array<u32>;
  ${bindings}

  @compute @workgroup_size(64)
  fn main(@builtin(global_invocation_id) id: vec3<u32>) {
    let rowsY = params.window.y - 1u;
    let row = id.x + id.y * params.stride;
    if (row >= rowsY * (params.window.z - 1u)) { return; }
    let cj = row % rowsY;
    let ck = row / rowsY;

    var ownV = 0u;
    var haloV = 0u;
    var ownQ = 0u;
    var haloQ = 0u;

    // The four rows of voxels around this row of cells. Stepping along x,
    // the far four corners of one cell are the near four of the next.
    let row0 = labelIndex(0u, cj, ck);
    let row2 = labelIndex(0u, cj + 1u, ck);
    let row4 = labelIndex(0u, cj, ck + 1u);
    let row6 = labelIndex(0u, cj + 1u, ck + 1u);
    var corner: array<u32, 8>;
    corner[1] = labels[row0];
    corner[3] = labels[row2];
    corner[5] = labels[row4];
    corner[7] = labels[row6];
    for (var ci = 0u; ci < params.window.x - 1u; ci++) {
      corner[0] = corner[1];
      corner[2] = corner[3];
      corner[4] = corner[5];
      corner[6] = corner[7];
      corner[1] = labels[row0 + ci + 1u];
      corner[3] = labels[row2 + ci + 1u];
      corner[5] = labels[row4 + ci + 1u];
      corner[7] = labels[row6 + ci + 1u];

      // No surface passes through a cell whose corners all agree.
      let first = corner[0];
      if (corner[1] == first && corner[2] == first && corner[3] == first && corner[4] == first &&
          corner[5] == first && corner[6] == first && corner[7] == first) { continue; }

      var place = array<u32, 3>(ci, cj, ck);
      var cell = array<i32, 3>(
        i32(ci) - i32(params.halo), i32(cj) - i32(params.halo), i32(ck) - i32(params.halo));
      var size = array<i32, 3>(i32(params.size.x), i32(params.size.y), i32(params.size.z));
      var low = array<i32, 3>(params.low.x, params.low.y, params.low.z);
      // The chunk's quads use the vertices of cells -1 to size - 1.
      let ownCell = cell[0] >= -1 && cell[0] < size[0] && cell[1] >= -1 && cell[1] < size[1] &&
          cell[2] >= -1 && cell[2] < size[2];

      var cellV = 0u;
      var cellOwnQ = 0u;
      var cellHaloQ = 0u;
      ${perCell}
      if (ownCell) { ownV += cellV; } else { haloV += cellV; }
      ownQ += cellOwnQ;
      haloQ += cellHaloQ;
    }
    ${afterRow}
  }
`;

/**
 * Runs `perLabel` once for each label among `corner`, in the order the
 * labels first appear. In scope: `label`, and `corners`, the set of
 * corners it is at as bits. Background is skipped.
 */
const eachLabel = (perLabel: string) => /* wgsl */ `
  for (var m = 0u; m < 8u; m++) {
    let label = corner[m];
    var isFirst = label != 0u;
    var corners = 0u;
    for (var n = 0u; n < 8u; n++) {
      if (corner[n] == label) {
        corners |= 1u << n;
        if (n < m) { isFirst = false; }
      }
    }
    if (isFirst) {
      ${perLabel}
    }
  }
`;

/**
 * Runs `perQuad` for each quad the cell makes. The three edges leaving
 * corner 0 are the cell's to make quads for. An edge whose two voxels
 * differ gets a quad in the surface of each of the two labels (not of
 * background). In scope:
 *
 *   e        the edge: 0, 1, 2 for x, y, z
 *   label    the label whose surface the quad is in
 *   near     whether that label is at corner 0 (else at the edge's far end)
 *   ownQuad  whether the quad is the chunk's own: an edge belongs to the
 *            chunk holding the voxel it leaves
 *
 * A quad joins the four cells around its edge, so edges on the low faces
 * of the window are left out: those cells are outside it.
 */
const eachQuad = (perQuad: string) => /* wgsl */ `
  for (var e = 0u; e < 3u; e++) {
    let other = corner[1u << e];
    let u = (e + 1u) % 3u;
    let w = (e + 2u) % 3u;
    if (other != first && place[u] > 0u && place[w] > 0u) {
      let ownQuad = cell[e] >= low[e] && cell[e] < size[e] &&
          cell[u] >= 0 && cell[u] < size[u] && cell[w] >= 0 && cell[w] < size[w];
      for (var side = 0u; side < 2u; side++) {
        let near = side == 0u;
        let label = select(other, first, near);
        if (label != 0u) {
          ${perQuad}
        }
      }
    }
  }
`;

// ---------------------------------------------------------------------------
// Pass 2: count.
//   writes  counts: per row, its own vertices, halo vertices, own quads,
//           halo quads
// ---------------------------------------------------------------------------

const count = walk(
  /* wgsl */ `@group(0) @binding(3) var<storage, read_write> counts: array<u32>;`,
  /* wgsl */ `
    // A vertex per patch of each label's surface in the cell.
    ${eachLabel(`cellV += tables[corners];`)}
    ${eachQuad(`if (ownQuad) { cellOwnQ++; } else { cellHaloQ++; }`)}
  `,
  /* wgsl */ `
    counts[4u * row] = ownV;
    counts[4u * row + 1u] = haloV;
    counts[4u * row + 2u] = ownQ;
    counts[4u * row + 3u] = haloQ;
  `
);

// ---------------------------------------------------------------------------
// Pass 3: vertices.
//   reads   offsets: per row, where each of its four counts starts
//           centers: where each patch's vertex is within its cell
//   writes  out: the vertices, four words each: x, y, z as floats, label
//           ids: per cell, the id of its first vertex, and a hint
// ---------------------------------------------------------------------------

const vertices = walk(
  /* wgsl */ `
    @group(0) @binding(3) var<storage, read> offsets: array<u32>;
    @group(0) @binding(4) var<storage, read> centers: array<f32>;
    @group(0) @binding(5) var<storage, read_write> ids: array<u32>;
    @group(0) @binding(6) var<storage, read_write> out: array<u32>;
  `,
  /* wgsl */ `
    let firstVertex = select(offsets[4u * row + 1u] + haloV, offsets[4u * row] + ownV, ownCell);
    var cellLabels = 0u;
    let origin = vec3<f32>(f32(cell[0]), f32(cell[1]), f32(cell[2]));
    ${eachLabel(/* wgsl */ `
      cellLabels++;
      for (var part = 0u; part < tables[corners]; part++) {
        // A patch's vertex is at the mean of the midpoints of the edges
        // it crosses.
        let middle = 12u * corners + 3u * part;
        let position = origin + vec3<f32>(centers[middle], centers[middle + 1u], centers[middle + 2u]);
        let v = 4u * (firstVertex + cellV);
        out[v] = bitcast<u32>(position.x);
        out[v + 1u] = bitcast<u32>(position.y);
        out[v + 2u] = bitcast<u32>(position.z);
        out[v + 3u] = label;
        cellV++;
      }
    `)}
    // The top two bits are a hint for finding a label's vertex in the
    // cell without reading its corners again: 1, the cell has one vertex;
    // 2, it has two labels with one vertex each; 0, neither.
    var hint = 0u;
    if (cellV == 1u) { hint = 1u; }
    if (cellV == 2u && cellLabels == 2u) { hint = 2u; }
    ids[cellIndex(ci, cj, ck)] = firstVertex | (hint << 30u);
  `
);

// ---------------------------------------------------------------------------
// Pass 4: quads.
//   reads   offsets, ids
//   writes  out: the quads, six vertex ids each: a b c, then c d a
// ---------------------------------------------------------------------------

const quads = walk(
  /* wgsl */ `
    @group(0) @binding(3) var<storage, read> offsets: array<u32>;
    @group(0) @binding(4) var<storage, read> ids: array<u32>;
    @group(0) @binding(5) var<storage, read_write> out: array<u32>;

    // The vertex of the patch of a label's surface that crosses edge
    // \`edge\` of a cell: the cell's first vertex, plus the patches of the
    // labels that come before this one in the cell, plus the patch's
    // number among the label's own.
    fn vertexAt(ci: u32, cj: u32, ck: u32, want: u32, edge: u32) -> u32 {
      let entry = ids[cellIndex(ci, cj, ck)];
      let hint = entry >> 30u;
      var vertex = entry & 0x3fffffffu;
      if (hint == 2u) {
        // Two labels, a vertex each: the second is the second label's.
        var m = 0u;
        var firstLabel = 0u;
        while (m < 8u && firstLabel == 0u) {
          firstLabel = labels[labelIndex(ci + (m & 1u), cj + ((m >> 1u) & 1u), ck + (m >> 2u))];
          m++;
        }
        if (firstLabel != want) { vertex++; }
      }
      if (hint == 0u) {
        var corner: array<u32, 8>;
        for (var m = 0u; m < 8u; m++) {
          corner[m] = labels[labelIndex(ci + (m & 1u), cj + ((m >> 1u) & 1u), ck + (m >> 2u))];
        }
        var before = 0u;
        var found = false;
        ${eachLabel(/* wgsl */ `
          if (!found) {
            if (label == want) {
              vertex += before + tables[256u + 12u * corners + edge];
              found = true;
            }
            before += tables[corners];
          }
        `)}
      }
      return vertex;
    }
  `,
  eachQuad(/* wgsl */ `
    // The four cells around the edge, counterclockwise seen from its far
    // end, and the number the edge has in each (see surface_patches.ts).
    var a: u32;
    var b: u32;
    var c: u32;
    var d: u32;
    if (e == 0u) {
      a = vertexAt(ci, cj, ck, label, 0u);
      b = vertexAt(ci, cj - 1u, ck, label, 1u);
      c = vertexAt(ci, cj - 1u, ck - 1u, label, 3u);
      d = vertexAt(ci, cj, ck - 1u, label, 2u);
    } else if (e == 1u) {
      a = vertexAt(ci, cj, ck, label, 4u);
      b = vertexAt(ci, cj, ck - 1u, label, 6u);
      c = vertexAt(ci - 1u, cj, ck - 1u, label, 7u);
      d = vertexAt(ci - 1u, cj, ck, label, 5u);
    } else {
      a = vertexAt(ci, cj, ck, label, 8u);
      b = vertexAt(ci - 1u, cj, ck, label, 9u);
      c = vertexAt(ci - 1u, cj - 1u, ck, label, 11u);
      d = vertexAt(ci, cj - 1u, ck, label, 10u);
    }
    var q: u32;
    if (ownQuad) {
      q = 6u * (offsets[4u * row + 2u] + ownQ + cellOwnQ);
      cellOwnQ++;
    } else {
      q = 6u * (offsets[4u * row + 3u] + haloQ + cellHaloQ);
      cellHaloQ++;
    }
    // Wound to face out of the label, which is at the edge's near end or
    // its far end.
    out[q] = a;
    out[q + 1u] = select(d, b, near);
    out[q + 2u] = c;
    // Both triangles end on a corner of the diagonal they share, which
    // lets a shader tell which diagonal of the quad that is.
    out[q + 3u] = c;
    out[q + 4u] = select(b, d, near);
    out[q + 5u] = a;
  `)
);

// ---------------------------------------------------------------------------
// Passes 5 to 8: over the mesh. One thread per quad or per vertex.
// ---------------------------------------------------------------------------

const meshParams = /* wgsl */ `
  struct Totals {
    vertexCount: u32,
    quadCount: u32,
    stride: u32,
    pad: u32,
  }
  @group(0) @binding(0) var<uniform> totals: Totals;
`;
const meshVertices = /* wgsl */ `
  ${meshParams}
  @group(0) @binding(1) var<storage, read> vertices: array<u32>;
  // Per vertex, a normal being summed: x, y, z and a spare word. Sums are
  // integers so that the order threads add in cannot change them, which
  // is what makes two chunks' copies of a vertex agree.
  @group(0) @binding(2) var<storage, read_write> sums: array<atomic<i32>>;
  fn position(v: u32) -> vec3<f32> {
    return vec3<f32>(
      bitcast<f32>(vertices[4u * v]),
      bitcast<f32>(vertices[4u * v + 1u]),
      bitcast<f32>(vertices[4u * v + 2u]));
  }
`;

/**
 * Pass 5: normals. One thread per quad adds its two triangles' area
 * vectors to their vertices, so a vertex's normal is weighted by area.
 */
const normals = /* wgsl */ `
  ${meshVertices}
  @group(0) @binding(3) var<storage, read> indices: array<u32>;
  fn add(v: u32, amount: vec3<i32>) {
    atomicAdd(&sums[4u * v], amount.x);
    atomicAdd(&sums[4u * v + 1u], amount.y);
    atomicAdd(&sums[4u * v + 2u], amount.z);
  }
  @compute @workgroup_size(64)
  fn main(@builtin(global_invocation_id) id: vec3<u32>) {
    let q = id.x + id.y * totals.stride;
    if (q >= totals.quadCount) { return; }
    let a = indices[6u * q];
    let b = indices[6u * q + 1u];
    let c = indices[6u * q + 2u];
    let d = indices[6u * q + 4u];
    let pa = position(a);
    let pc = position(c);
    let first = vec3<i32>(round(cross(position(b) - pa, pc - pa) * 4096.0));
    let second = vec3<i32>(round(cross(pc - pa, position(d) - pa) * 4096.0));
    add(a, first + second);
    add(b, first);
    add(c, first + second);
    add(d, second);
  }
`;

/**
 * Pass 6, before each smoothing pass: one thread per vertex scales its
 * normal to length 1024, so that neighbors count equally when averaged.
 */
const unitNormals = /* wgsl */ `
  ${meshParams}
  @group(0) @binding(1) var<storage, read_write> sums: array<atomic<i32>>;
  @compute @workgroup_size(64)
  fn main(@builtin(global_invocation_id) id: vec3<u32>) {
    let v = id.x + id.y * totals.stride;
    if (v >= totals.vertexCount) { return; }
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

/**
 * Pass 7, a smoothing pass: one thread per quad adds, to each of its
 * vertices, the normals of the two vertices it shares an edge of the quad
 * with. `into` starts as a copy of `source`.
 */
const spreadNormals = /* wgsl */ `
  ${meshParams}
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
    let q = id.x + id.y * totals.stride;
    if (q >= totals.quadCount) { return; }
    var v = array<u32, 4>(indices[6u * q], indices[6u * q + 1u], indices[6u * q + 2u], indices[6u * q + 4u]);
    for (var k = 0u; k < 4u; k++) {
      let a = v[k];
      let b = v[(k + 1u) & 3u];
      give(a, b);
      give(b, a);
    }
  }
`;

/**
 * Pass 8: finish. One thread per vertex of the chunk's own (they come
 * first) writes its position and unit normal as floats, and its label.
 */
const finish = /* wgsl */ `
  ${meshVertices}
  @group(0) @binding(3) var<storage, read_write> out: array<f32>;
  @group(0) @binding(4) var<storage, read_write> outLabels: array<u32>;
  @compute @workgroup_size(64)
  fn main(@builtin(global_invocation_id) id: vec3<u32>) {
    let v = id.x + id.y * totals.stride;
    if (v >= totals.vertexCount) { return; }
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

/** The passes by name, as {@link GpuCompute.create} takes them. */
export const SHADERS = {
  materialize,
  count,
  vertices,
  quads,
  normals,
  unitNormals,
  spreadNormals,
  finish,
};
