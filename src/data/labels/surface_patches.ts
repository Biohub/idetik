// The separate patches of surface that pass through a cell, for each of
// the 256 ways its eight corners can be inside or outside a label. A patch
// crosses a loop of the cell's edges, the loops marching cubes would
// triangulate. On a face with two diagonal inside corners, the corners are
// joined; the choice depends on the face alone, so the two cells sharing a
// face agree.
//
// Corner bit = dx | dy << 1 | dz << 2. Edges are numbered axis * 4 + i:
// along x between corners (0,1) (2,3) (4,5) (6,7), along y between (0,2)
// (1,3) (4,6) (5,7), along z between (0,4) (1,5) (2,6) (3,7).

const EDGE_A = Uint8Array.of(0, 2, 4, 6, 0, 1, 4, 5, 0, 1, 2, 3);
const EDGE_B = Uint8Array.of(1, 3, 5, 7, 2, 3, 6, 7, 4, 5, 6, 7);

function edgeBetween(a: number, b: number) {
  for (let e = 0; e < 12; e++) {
    if (
      (EDGE_A[e] === a && EDGE_B[e] === b) ||
      (EDGE_A[e] === b && EDGE_B[e] === a)
    ) {
      return e;
    }
  }
  throw new Error("Corners do not share an edge");
}

// Each face as its corners in cyclic order and the edges between
// consecutive corners: edge i joins corner i and corner i + 1.
const FACES = (() => {
  const faces: { corners: number[]; edges: number[] }[] = [];
  for (let axis = 0; axis < 3; axis++) {
    const u = (axis + 1) % 3;
    const v = (axis + 2) % 3;
    for (let side = 0; side < 2; side++) {
      const corners = [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ].map(([du, dv]) => (side << axis) | (du << u) | (dv << v));
      const edges = corners.map((c, i) => edgeBetween(c, corners[(i + 1) % 4]));
      faces.push({ corners, edges });
    }
  }
  return faces;
})();

// The patch of each crossing edge of a case, numbered from 0, or -1 for
// edges that do not cross. The surface on a face joins the two crossing
// edges around each run of inside corners; patches are the edges those
// joins connect.
//
// On a face with two diagonal inside corners the surface could go around
// each inside corner, keeping the two apart, or around each outside corner,
// joining them. They are joined, so a sheet one voxel thick that steps
// diagonally stays in one piece; what gets cut instead is a gap one voxel
// wide that steps diagonally.
function patchesOfCase(inside: number): number[] {
  const isInside = (corner: number) => ((inside >> corner) & 1) === 1;
  const group = Array.from({ length: 12 }, (_, edge) => edge);
  const find = (edge: number): number =>
    group[edge] === edge ? edge : (group[edge] = find(group[edge]));
  for (const { corners, edges } of FACES) {
    const states = corners.map(isInside);
    const crossings = states.filter((s, i) => s !== states[(i + 1) % 4]).length;
    // Four crossings mean two diagonal inside corners.
    const ambiguous = crossings === 4;
    for (let i = 0; i < 4; i++) {
      if (ambiguous) {
        // Around each outside corner.
        if (!states[i]) group[find(edges[(i + 3) % 4])] = find(edges[i]);
        continue;
      }
      // A run of inside corners starts after an outside one.
      if (!states[i] || states[(i + 3) % 4]) continue;
      let last = i;
      while (states[(last + 1) % 4]) last = (last + 1) % 4;
      group[find(edges[(i + 3) % 4])] = find(edges[last]);
    }
  }
  const numbers = new Map<number, number>();
  const patches: number[] = [];
  for (let edge = 0; edge < 12; edge++) {
    if (isInside(EDGE_A[edge]) === isInside(EDGE_B[edge])) {
      patches.push(-1);
      continue;
    }
    const root = find(edge);
    if (!numbers.has(root)) numbers.set(root, numbers.size);
    patches.push(numbers.get(root)!);
  }
  return patches;
}

/** The patches of every case, as flat tables. */
export type PatchTables = {
  /** The number of patches in each case, at most 4. */
  count: Uint8Array;
  /** The patch crossing each edge, at case * 12 + edge; 0 where none does. */
  ofEdge: Uint8Array;
  /**
   * Where each patch starts in its cell: the mean of the midpoints of its
   * edges, at case * 12 + 3 * patch.
   */
  center: Float64Array;
};

function makePatchTables(): PatchTables {
  const count = new Uint8Array(256);
  const ofEdge = new Uint8Array(256 * 12);
  const center = new Float64Array(256 * 12);
  for (let inside = 0; inside < 256; inside++) {
    const patches = patchesOfCase(inside);
    const sizes = [0, 0, 0, 0];
    for (const patch of patches) if (patch >= 0) sizes[patch] += 1;
    count[inside] = sizes.filter((size) => size > 0).length;
    patches.forEach((patch, edge) => {
      if (patch < 0) return;
      ofEdge[inside * 12 + edge] = patch;
      const a = EDGE_A[edge];
      const b = EDGE_B[edge];
      for (let d = 0; d < 3; d++) {
        center[inside * 12 + 3 * patch + d] +=
          (((a >> d) & 1) + ((b >> d) & 1)) / 2 / sizes[patch];
      }
    });
  }
  return { count, ofEdge, center };
}

export const PATCH_TABLES = makePatchTables();
