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
  | "marker"
  | "label";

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
  label: 9,
};

/**
 * How a vertex attribute's components are stored and handed to the shader,
 * named as in WebGPU. `uint` components reach the shader as integers and
 * `snorm` components as floats scaled to [-1, 1].
 */
export type GeometryAttributeFormat =
  | "float32"
  | "uint16"
  | "snorm8"
  | "uint32";

const formatBytes: Record<GeometryAttributeFormat, number> = {
  float32: 4,
  uint16: 2,
  snorm8: 1,
  uint32: 4,
};

type GeometryAttribute = {
  type: GeometryAttributeType;
  itemSize: number;
  /** Where the attribute starts within a vertex, in bytes. */
  offset: number;
  /** The format of each component. Defaults to `"float32"`. */
  format?: GeometryAttributeFormat;
};

/**
 * A geometry's vertices: floats, or 32-bit words for vertices that pack
 * attributes of other formats.
 */
type GeometryVertexData = Float32Array | Uint32Array;

export class Geometry extends Node {
  public instanceCount: number | null = null;
  private boundingBox_: Box3 | null = null;
  protected primitive_: Primitive;
  protected attributes_: Required<GeometryAttribute>[];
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
    this.attributes_.push({ ...attr, format: attr.format ?? "float32" });
    this.boundingBox_ = null;
  }

  public get vertexCount() {
    return this.vertexData_.byteLength / this.strideBytes;
  }

  public get strideBytes() {
    return this.attributes_.reduce(
      (bytes, attr) => bytes + attr.itemSize * formatBytes[attr.format],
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

  public get boundingBox() {
    if (this.boundingBox_ === null) {
      const attr = this.getAttribute("position");
      if (!attr || this.vertexCount === 0) {
        throw new Error("Failed to generate bounding box");
      }
      if (attr.format !== "float32") {
        throw new Error("Bounding boxes need float32 positions");
      }

      const stride = this.strideBytes / Float32Array.BYTES_PER_ELEMENT;
      const offset = attr.offset / Float32Array.BYTES_PER_ELEMENT;
      const box = new Box3();
      const point = vec3.create();
      for (let i = 0; i < this.vertexData_.length; i += stride) {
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
