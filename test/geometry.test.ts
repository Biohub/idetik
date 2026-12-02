import { expect, test } from "vitest";
import { Geometry } from "@/core/geometry";

test("a vertex's size follows its attributes' formats", () => {
  // Five vertices of twelve bytes: three shorts, two bytes, one integer.
  const geometry = new Geometry(new Uint32Array(3 * 5));
  geometry.addAttribute({
    type: "position",
    itemSize: 3,
    offset: 0,
    format: "uint16",
  });
  geometry.addAttribute({
    type: "normal",
    itemSize: 2,
    offset: 6,
    format: "snorm8",
  });
  geometry.addAttribute({
    type: "color",
    itemSize: 1,
    offset: 8,
    format: "uint32",
  });
  expect(geometry.strideBytes).toBe(12);
  expect(geometry.vertexCount).toBe(5);
});
