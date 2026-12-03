import { expect, test } from "vitest";
import { Texture2D } from "@/objects/textures/texture_2d";

test("a label tree's words fill a texture four to a texel", () => {
  const words = Uint32Array.from({ length: 22 }, (_, i) => i + 1);
  const texture = Texture2D.createWithLabelTree(words);
  expect(texture.dataFormat).toBe("rgba");
  expect(texture.dataType).toBe("unsigned_int");
  // Six texels, in rows of four.
  expect([texture.width, texture.height]).toEqual([4, 2]);
  const data = texture.data as Uint32Array;
  expect(data.length).toBe(4 * 4 * 2);
  expect(Array.from(data.subarray(0, 22))).toEqual(Array.from(words));
  expect(data.subarray(22).every((word) => word === 0)).toBe(true);
});

test("a tree with no words becomes one texel of background", () => {
  const texture = Texture2D.createWithLabelTree(new Uint32Array(0));
  expect([texture.width, texture.height]).toEqual([1, 1]);
  expect(Array.from(texture.data as Uint32Array)).toEqual([0, 0, 0, 0]);
});
