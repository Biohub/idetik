import { expect, test } from "vitest";
import { vec3 } from "gl-matrix";
import { Geometry } from "@/core/geometry";
import { Box3 } from "@/math/box3";

test("a vertex's size follows its attributes' component types", () => {
  // Five vertices of twelve bytes: three shorts, two bytes, one integer.
  const geometry = new Geometry(new Uint32Array(3 * 5), []);
  geometry.addAttribute({
    type: "position",
    itemSize: 3,
    offset: 0,
    componentType: "unsigned_short",
  });
  geometry.addAttribute({
    type: "normal",
    itemSize: 2,
    offset: 6,
    componentType: "byte",
    normalized: true,
  });
  geometry.addAttribute({
    type: "color",
    itemSize: 1,
    offset: 8,
    componentType: "unsigned_int",
    integer: true,
  });
  expect(geometry.strideBytes).toBe(12);
  expect(geometry.vertexCount).toBe(5);

  // Positions that are not floats cannot be read back for a bounding box.
  expect(() => geometry.boundingBox).toThrow();
  const box = new Box3(vec3.fromValues(0, 0, 0), vec3.fromValues(1, 1, 1));
  geometry.setBoundingBox(box);
  expect(geometry.boundingBox).toBe(box);
});
