import { expect, test } from "vitest";
import { encodeLabelTree } from "@/data/labels/label_tree";
import { meshLabelChunk, type LabelChunk } from "@/data/labels/label_mesher";

// Two chunks side by side in x, with labels that cross and touch at the
// face between them and reach the volume's edge.
const SIZE = [12, 10, 9] as const;
const WIDTH = 2 * SIZE[0];

function labelAt(x: number, y: number, z: number) {
  if (x < 0 || y < 0 || z < 0) return 0;
  if (x >= WIDTH || y >= SIZE[1] || z >= SIZE[2]) return 0;
  if (y < 3 && z < 4) return x < 14 ? 1 : 2;
  if (Math.abs(x - 12) + Math.abs(y - 6) + Math.abs(z - 5) < 4) return 3;
  if (x === 11 && y === 8 && z === 8) return 4;
  if (x === 12 && y === 9 && z === 8) return 4;
  return 0;
}

function chunk(cx: number): LabelChunk {
  const data = new Uint32Array(SIZE[0] * SIZE[1] * SIZE[2]);
  let at = 0;
  for (let z = 0; z < SIZE[2]; z++)
    for (let y = 0; y < SIZE[1]; y++)
      for (let x = 0; x < SIZE[0]; x++)
        data[at++] = labelAt(x + cx * SIZE[0], y, z);
  return { words: encodeLabelTree(data, SIZE), size: SIZE };
}

test("chunk meshes meet: one quad per label face, closed surfaces, equal normals", () => {
  const chunks = [chunk(0), chunk(1)];
  const meshes = chunks.map((_, cx) => {
    const neighborhood = new Array<LabelChunk | null>(27).fill(null);
    neighborhood[13] = chunks[cx];
    if (cx > 0) neighborhood[12] = chunks[cx - 1];
    if (cx < 1) neighborhood[14] = chunks[cx + 1];
    return meshLabelChunk(neighborhood);
  });

  let expected = 0;
  for (let z = -1; z < SIZE[2]; z++)
    for (let y = -1; y < SIZE[1]; y++)
      for (let x = -1; x < WIDTH; x++)
        for (const [dx, dy, dz] of [
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
        ]) {
          const a = labelAt(x, y, z);
          const b = labelAt(x + dx, y + dy, z + dz);
          if (a !== b) expected += (a !== 0 ? 1 : 0) + (b !== 0 ? 1 : 0);
        }

  // Each edge of a closed surface is walked once in each direction.
  const edges = new Map<string, number>();
  // The vertices along the shared face are made by both chunks.
  const normals = new Map<string, number[]>();
  let shared = 0;
  let quads = 0;
  meshes.forEach((mesh, cx) => {
    const key = (v: number) =>
      [
        mesh.labels[v],
        Math.round(840 * (mesh.vertices[6 * v] + cx * SIZE[0])),
        Math.round(840 * mesh.vertices[6 * v + 1]),
        Math.round(840 * mesh.vertices[6 * v + 2]),
      ].join(",");
    for (let v = 0; v < mesh.labels.length; v++) {
      const normal = [...mesh.vertices.subarray(6 * v + 3, 6 * v + 6)];
      const other = normals.get(key(v));
      if (other) {
        shared++;
        expect(normal).toEqual(other);
      }
      normals.set(key(v), normal);
    }
    for (let i = 0; i < mesh.indices.length; i += 6) {
      const corners = [0, 1, 2, 4].map((k) => key(mesh.indices[i + k]));
      corners.forEach((from, k) => {
        const to = corners[(k + 1) % 4];
        edges.set(`${from}>${to}`, (edges.get(`${from}>${to}`) ?? 0) + 1);
        edges.set(`${to}>${from}`, (edges.get(`${to}>${from}`) ?? 0) - 1);
      });
      quads++;
    }
  });

  expect(quads).toBe(expected);
  expect([...edges.values()].every((count) => count === 0)).toBe(true);
  expect(shared).toBeGreaterThan(0);
});
