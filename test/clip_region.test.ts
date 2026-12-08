import { expect, test } from "vitest";
import { ClipRegion } from "@/core/clip_region";

const tetrahedron = [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1];

test("shapes contain their inside and not their outside", () => {
  const box = ClipRegion.box([0, 0, 0], [2, 4, 6]);
  expect(box.contains([1, 2, 3])).toBe(true);
  expect(box.contains([1, 2, 6.5])).toBe(false);

  const sphere = ClipRegion.sphere([10, 0, 0], 2);
  expect(sphere.contains([10, 1.5, 0])).toBe(true);
  expect(sphere.contains([10, 2.5, 0])).toBe(false);

  const slab = ClipRegion.slab([0, 0, 0], [1, 1, 0], 2, 100);
  expect(slab.contains([0.5, 0.5, 30])).toBe(true);
  expect(slab.contains([1, 1, 0])).toBe(false);
});

test("a mesh that is open or not convex is refused", () => {
  const closed = [0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3];
  expect(
    () => new ClipRegion(new Float32Array(tetrahedron), new Uint32Array(closed))
  ).not.toThrow();

  const open = closed.slice(0, 9).concat([1, 2, 3, 1, 2, 3]);
  expect(
    () => new ClipRegion(new Float32Array(tetrahedron), new Uint32Array(open))
  ).toThrow(/closed/);

  // Two tetrahedra sharing the face 1 2 3, the second pointing inward
  // past the first's apex, make a closed shape with a dent.
  const dented = new Float32Array([...tetrahedron, 0.3, 0.3, 0.3]);
  const faces = [0, 2, 1, 0, 1, 3, 0, 3, 2, 4, 1, 2, 4, 3, 1, 4, 2, 3];
  expect(() => new ClipRegion(dented, new Uint32Array(faces))).toThrow(
    /convex/
  );
});
