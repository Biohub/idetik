import { vec3 } from "gl-matrix";
import { Texture2D } from "./texture_2d";

/**
 * A texture of a chunk's label tree words, four to a texel so that a tree
 * node is one fetch. Word `i` is channel `i % 4` of texel `i / 4`, and
 * texels fill rows of the texture's width. The width is a power of two,
 * so shaders find a texel with a shift, and the texture is about square
 * but no wider or taller than `maxSize`. A tree with no words (a chunk of
 * background alone) becomes one texel of zeros, which reads as
 * background.
 */
export class LabelTreeTexture extends Texture2D {
  /** The size in voxels of the chunk the tree covers. */
  public readonly chunkSize: vec3;

  constructor(
    words: Uint32Array,
    chunkSize: { x: number; y: number; z: number },
    maxSize = Infinity
  ) {
    const texels = Math.max(1, Math.ceil(words.length / 4));
    let width = 1;
    while (width * width < texels && 2 * width <= maxSize) width *= 2;
    const height = Math.ceil(texels / width);
    if (height > maxSize) {
      throw new Error(
        `A label tree of ${words.length} words does not fit in a texture ` +
          `of at most ${maxSize} texels a side`
      );
    }
    const data = new Uint32Array(4 * width * height);
    data.set(words);
    super(data, width, height);
    this.dataFormat = "rgba";
    this.chunkSize = vec3.fromValues(chunkSize.x, chunkSize.y, chunkSize.z);
  }
}
