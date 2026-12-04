import { vec3 } from "gl-matrix";
import { RenderableObject } from "../../core/renderable_object";
import type { Chunk } from "../../data/chunk";
import { BoxGeometry } from "../geometry/box_geometry";
import {
  makeColorCycleTexture,
  makeColorLookupTableTexture,
  validateColorMap,
  type LabelColorMapProps,
} from "./label_image_renderable";

/**
 * Initialization properties for constructing a label volume renderable.
 */
export type LabelVolumeRenderableProps = {
  /** Colors to apply to label values. */
  colorMap: LabelColorMapProps;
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

  private readonly chunkSize_ = vec3.create();
  private readonly endsLow_ = vec3.create();
  private readonly endsHigh_ = vec3.create();

  /**
   * Creates a label volume renderable with no chunk.
   *
   * @param props - Initialization properties.
   */
  constructor({
    colorMap,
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
    this.setColorMap(colorMap);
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
  public setChunk(chunk: Chunk, grid: readonly [number, number, number]) {
    if (!chunk.texture || chunk.encoding !== "label_tree") {
      throw new Error("A label volume draws chunks held as label trees");
    }
    this.setTexture(0, chunk.texture);

    const { shape, scale, offset, chunkIndex } = chunk;
    vec3.set(this.chunkSize_, shape.x, shape.y, shape.z);
    const index = [chunkIndex.x, chunkIndex.y, chunkIndex.z];
    for (let axis = 0; axis < 3; axis++) {
      this.endsLow_[axis] = index[axis] === 0 ? 1 : 0;
      this.endsHigh_[axis] = index[axis] === grid[axis] - 1 ? 1 : 0;
    }

    const worldSize = [shape.x * scale.x, shape.y * scale.y, shape.z * scale.z];
    this.transform.setScale([worldSize[0], worldSize[1], worldSize[2]]);
    this.transform.setTranslation([
      offset.x + worldSize[0] / 2,
      offset.y + worldSize[1] / 2,
      offset.z + worldSize[2] / 2,
    ]);
  }

  /**
   * Replaces the label color map. The previous color map textures are
   * marked stale for GPU disposal.
   *
   * @param colorMap - The new color map.
   */
  public setColorMap(colorMap: LabelColorMapProps) {
    const validated = validateColorMap(colorMap);
    this.markStaleTexture(this.textures[1]);
    this.markStaleTexture(this.textures[2]);
    this.setTexture(1, makeColorCycleTexture(validated.cycle));
    this.setTexture(2, makeColorLookupTableTexture(validated.lookupTable));
  }

  /** Returns the label tree, color map and lighting uniforms. */
  public override getUniforms() {
    return {
      u_words: 0,
      u_colorCycleSampler: 1,
      u_colorLookupTableSampler: 2,
      u_chunkSize: this.chunkSize_,
      u_endsLow: this.endsLow_,
      u_endsHigh: this.endsHigh_,
      u_ambientStrength: this.ambientStrength,
      u_diffuseStrength: this.diffuseStrength,
    };
  }
}
