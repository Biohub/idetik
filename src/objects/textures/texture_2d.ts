import {
  DataTextureTypedArray,
  Texture,
  bufferToDataType,
} from "../../objects/textures/texture";

export class Texture2D extends Texture {
  private readonly width_: number;
  private readonly height_: number;

  constructor(data: DataTextureTypedArray, width: number, height: number) {
    super();
    this.dataFormat = "scalar";
    this.dataType = bufferToDataType(data);

    this.data_ = data;
    this.width_ = width;
    this.height_ = height;
  }

  /**
   * A texture of a label tree's words, four to a texel so that a tree
   * node is one fetch. Word `i` is channel `i % 4` of texel `i / 4`, and
   * texels fill rows of the texture's width. A tree with no words (a
   * chunk of background alone) becomes one texel of zeros, which reads as
   * background.
   */
  public static createWithLabelTree(words: Uint32Array): Texture2D {
    const texels = Math.max(1, Math.ceil(words.length / 4));
    let width = 1;
    while (width * width < texels) width *= 2;
    const height = Math.ceil(texels / width);
    const data = new Uint32Array(4 * width * height);
    data.set(words);
    const texture = new Texture2D(data, width, height);
    texture.dataFormat = "rgba";
    return texture;
  }

  public get type() {
    return "Texture2D";
  }

  public get width() {
    return this.width_;
  }

  public get height() {
    return this.height_;
  }
}
