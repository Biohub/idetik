import { Node } from "./node";
import { Box3 } from "../math/box3";
import { vec3 } from "gl-matrix";

export type Primitive = "triangles" | "points" | "lines";

type GeometryAttributeType =
  | "position"
  | "normal"
  | "uv"
  | "next_position"
  | "previous_position"
  | "direction"
  | "color"
  | "size"
  | "marker";

export const GeometryAttributeIndex: Record<GeometryAttributeType, number> = {
  position: 0,
  normal: 1,
  uv: 2,
  next_position: 3,
  previous_position: 4,
  direction: 5,
  color: 6,
  size: 7,
  marker: 8,
};

/** How the components of a vertex attribute are stored. */
export type GeometryComponentType =
  | "float"
  | "byte"
  | "unsigned_byte"
  | "short"
  | "unsigned_short"
  | "int"
  | "unsigned_int";

const componentBytes: Record<GeometryComponentType, number> = {
  float: 4,
  byte: 1,
  unsigned_byte: 1,
  short: 2,
  unsigned_short: 2,
  int: 4,
  unsigned_int: 4,
};

export type GeometryAttribute = {
  type: GeometryAttributeType;
  /** The number of components. */
  itemSize: number;
  /** Where the attribute starts within a vertex, in bytes. */
  offset: number;
  /** How its components are stored. Defaults to `"float"`. */
  componentType?: GeometryComponentType;
  /**
   * Hands components that are not floats to the shader as integers.
   * Otherwise they are converted to floats.
   */
  integer?: boolean;
  /**
   * Scales components converted to floats to [0, 1], or [-1, 1] for
   * signed types, instead of keeping their values.
   */
  normalized?: boolean;
};

/**
 * A geometry's vertices: floats, or 32-bit words for vertices that pack
 * attributes of other types.
 */
export type GeometryVertexData = Float32Array | Uint32Array;

export class Geometry extends Node {
  public instanceCount: number | null = null;
  private boundingBox_: Box3 | null = null;
  protected primitive_: Primitive;
  protected attributes_: GeometryAttribute[];
  protected vertexData_: GeometryVertexData;
  protected indexData_: Uint32Array;

  constructor(
    vertexData: number[] | GeometryVertexData = [],
    indexData: number[] | Uint32Array = [],
    primitive: Primitive = "triangles"
  ) {
    super();
    this.vertexData_ = Array.isArray(vertexData)
      ? new Float32Array(vertexData)
      : vertexData;
    this.indexData_ =
      indexData instanceof Uint32Array ? indexData : new Uint32Array(indexData);
    this.primitive_ = primitive;
    this.attributes_ = [];
  }

  public addAttribute(attr: GeometryAttribute) {
    this.attributes_.push(attr);
    this.boundingBox_ = null;
  }

  public get vertexCount() {
    return this.vertexData_.byteLength / this.strideBytes;
  }

  /** The size of a vertex in 32-bit words. */
  public get stride() {
    return this.strideBytes / Float32Array.BYTES_PER_ELEMENT;
  }

  /** The size of a vertex in bytes. */
  public get strideBytes() {
    return this.attributes_.reduce(
      (bytes, attr) =>
        bytes + attr.itemSize * componentBytes[attr.componentType ?? "float"],
      0
    );
  }

  public get primitive() {
    return this.primitive_;
  }

  public get vertexData() {
    return this.vertexData_;
  }

  public get indexData() {
    return this.indexData_;
  }

  public get attributes() {
    return this.attributes_;
  }

  /**
   * Sets the bounding box, for geometries whose positions are not floats
   * and so cannot be read back to compute it.
   */
  public setBoundingBox(box: Box3) {
    this.boundingBox_ = box;
  }

  public get boundingBox() {
    if (this.boundingBox_ === null) {
      const attr = this.getAttribute("position");
      if (!attr || this.vertexCount === 0) {
        throw new Error("Failed to generate bounding box");
      }
      if ((attr.componentType ?? "float") !== "float") {
        throw new Error(
          "Positions that are not floats need setBoundingBox to be called"
        );
      }

      const offset = (attr.offset ?? 0) / Float32Array.BYTES_PER_ELEMENT;
      const box = new Box3();
      const point = vec3.create();
      for (let i = 0; i < this.vertexData_.length; i += this.stride) {
        point[0] = this.vertexData_[i + offset + 0];
        point[1] = this.vertexData_[i + offset + 1];
        point[2] = this.vertexData_[i + offset + 2];
        box.expandWithPoint(point);
      }

      this.boundingBox_ = box;
    }
    return this.boundingBox_;
  }

  public get type() {
    return "Geometry";
  }

  private getAttribute(type: GeometryAttributeType) {
    return this.attributes_.find((a) => a.type === type);
  }
}
