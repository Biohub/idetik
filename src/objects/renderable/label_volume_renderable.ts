import { vec3 } from "gl-matrix";
import { RenderableObject } from "../../core/renderable_object";
import type { Chunk } from "../../data/chunk";
import { BoxGeometry } from "../geometry/box_geometry";
import type { Texture } from "../textures/texture";
import { LabelTreeTexture } from "../textures/label_tree_texture";

/**
 * Initialization properties for constructing a label volume renderable.
 */
export type LabelVolumeRenderableProps = {
  /**
   * The label color map's textures, as `makeColorCycleTexture` and
   * `makeColorLookupTableTexture` make them. The renderable does not own
   * them, so that one pair can serve every chunk of a layer.
   */
  colorMapTextures: readonly [cycle: Texture, lookupTable: Texture];
  /** Ambient lighting contribution. Defaults to `0.25`. */
  ambientStrength?: number;
  /** Diffuse lighting contribution. Defaults to `0.75`. */
  diffuseStrength?: number;
};

/**
 * A box that draws the labels of one chunk as opaque surfaces by tracing
 * rays through the chunk's label tree in the fragment shader.
 *
 * The renderable holds no geometry of the labels: it reads the texture
 * the chunk manager made from the chunk's label tree. It writes depth, so
 * chunks and other layers hide each other. {@link LabelVolumeLayer}
 * constructs one per chunk.
 *
 * @group Renderables
 */
export class LabelVolumeRenderable extends RenderableObject {
  /** Ambient lighting contribution. */
  public ambientStrength: number;
  /** Diffuse lighting contribution. */
  public diffuseStrength: number;

  private readonly endsLow_ = vec3.create();
  private readonly endsHigh_ = vec3.create();

  /**
   * Creates a label volume renderable with no chunk.
   *
   * @param props - Initialization properties.
   */
  constructor({
    colorMapTextures,
    ambientStrength = 0.25,
    diffuseStrength = 0.75,
  }: LabelVolumeRenderableProps) {
    super();
    this.ambientStrength = ambientStrength;
    this.diffuseStrength = diffuseStrength;
    this.geometry = new BoxGeometry(1, 1, 1, 1, 1, 1);
    // Back faces only: the ray of each pixel ends at its fragment, and
    // still runs with the camera inside the chunk.
    this.cullFaceMode = "front";
    this.setColorMapTextures(colorMapTextures);
    this.programName = "labelVolume";
    this.depthProgramName = "labelVolumeDepth";
  }

  /** Identifies the renderable type as `LabelVolumeRenderable`. */
  public get type() {
    return "LabelVolumeRenderable";
  }

  /**
   * Draws the given chunk: reads its label tree texture and places the
   * box over the chunk.
   *
   * @param chunk - A chunk held as a label tree, with its texture.
   * @param grid - The number of chunks of the chunk's level of detail
   * along x, y and z.
   */
  public setChunk(chunk: Chunk, grid: { x: number; y: number; z: number }) {
    if (!(chunk.texture instanceof LabelTreeTexture)) {
      throw new Error("A label volume draws chunks held as label trees");
    }
    this.setTexture(0, chunk.texture);

    const { shape, scale, offset, chunkIndex } = chunk;
    (["x", "y", "z"] as const).forEach((axis, i) => {
      this.endsLow_[i] = chunkIndex[axis] === 0 ? 1 : 0;
      this.endsHigh_[i] = chunkIndex[axis] === grid[axis] - 1 ? 1 : 0;
    });

    const worldSize = [shape.x * scale.x, shape.y * scale.y, shape.z * scale.z];
    this.transform.setScale([worldSize[0], worldSize[1], worldSize[2]]);
    this.transform.setTranslation([
      offset.x + worldSize[0] / 2,
      offset.y + worldSize[1] / 2,
      offset.z + worldSize[2] / 2,
    ]);
  }

  /**
   * Replaces the label color map's textures. The renderable does not
   * dispose the previous ones.
   *
   * @param textures - The color cycle and lookup table textures.
   */
  public setColorMapTextures([cycle, lookupTable]: readonly [
    Texture,
    Texture,
  ]) {
    this.setTexture(1, cycle);
    this.setTexture(2, lookupTable);
  }

  /** Returns the label tree, color map and lighting uniforms. */
  public override getUniforms() {
    return {
      u_words: 0,
      u_colorCycleSampler: 1,
      u_colorLookupTableSampler: 2,
      u_chunkSize: (this.textures[0] as LabelTreeTexture).chunkSize,
      u_endsLow: this.endsLow_,
      u_endsHigh: this.endsHigh_,
      u_ambientStrength: this.ambientStrength,
      u_diffuseStrength: this.diffuseStrength,
    };
  }
}
