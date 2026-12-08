import { quat, vec3 } from "gl-matrix";
import { Geometry } from "./geometry";

type Plane = { normal: vec3; offset: number };

/**
 * A closed convex shape in world space that 3D content is kept inside.
 *
 * Set one on a layer that supports clip regions, such as
 * {@link VolumeLayer}, to draw only the part of it inside the region: a
 * box crops, a slab is a thick slice at any angle, and a sphere shows a
 * neighborhood of a point. Other layers in the viewport are not
 * affected, and layers can share a region.
 *
 * ```ts
 * volumeLayer.clipRegion = ClipRegion.sphere([50, 50, 50], 20);
 * volumeLayer.clipRegion = ClipRegion.slab([0, 0, 50], [0, 0, 1], 10, 500);
 * volumeLayer.clipRegion = null;
 * ```
 *
 * @group Core
 */
export class ClipRegion {
  /** The region's surface, as triangles in world space. */
  public readonly geometry: Geometry;

  private readonly planes_: Plane[];

  /**
   * Creates a region from a closed convex mesh. Throws if the mesh is not
   * closed or not convex: either would clip the wrong part of the scene.
   *
   * @param positions - Three world-space coordinates per vertex.
   * @param indices - Three vertex indices per triangle, in either winding.
   */
  constructor(positions: Float32Array, indices: Uint32Array) {
    this.planes_ = validate(positions, indices);
    this.geometry = new Geometry(positions, indices);
    this.geometry.addAttribute({ type: "position", itemSize: 3, offset: 0 });
  }

  /** Whether a world-space point is inside the region. */
  public contains(point: vec3): boolean {
    return this.planes_.every(
      (plane) => vec3.dot(plane.normal, point) <= plane.offset
    );
  }

  /**
   * An axis-aligned box.
   *
   * @param min - The corner with the smallest coordinates.
   * @param max - The corner with the largest coordinates.
   */
  public static box(min: vec3, max: vec3): ClipRegion {
    const size = vec3.subtract(vec3.create(), max, min);
    const center = vec3.lerp(vec3.create(), min, max, 0.5);
    return orientedBox(center, quat.create(), size);
  }

  /**
   * A slab: everything within half of `thickness` of a plane, out to half
   * of `width` from `point` across it.
   *
   * @param point - A point on the slab's middle plane.
   * @param normal - The direction the slab is thin along.
   * @param thickness - The slab's thickness.
   * @param width - The slab's size across, which should cover the scene.
   */
  public static slab(
    point: vec3,
    normal: vec3,
    thickness: number,
    width: number
  ): ClipRegion {
    const along = vec3.normalize(vec3.create(), normal);
    const rotation = quat.rotationTo(quat.create(), [0, 0, 1], along);
    return orientedBox(point, rotation, [width, width, thickness]);
  }

  /**
   * A sphere, as a mesh of the given number of segments around.
   *
   * @param center - The sphere's center.
   * @param radius - The sphere's radius.
   * @param segments - Segments around the sphere. Defaults to `48`.
   */
  public static sphere(
    center: vec3,
    radius: number,
    segments = 48
  ): ClipRegion {
    const rings = Math.max(2, Math.round(segments / 2));
    const positions: number[] = [];
    const indices: number[] = [];
    const ring = (r: number, k: number) =>
      1 + (r - 1) * segments + (k % segments);
    positions.push(center[0], center[1] + radius, center[2]);
    for (let r = 1; r < rings; r++) {
      const polar = (Math.PI * r) / rings;
      for (let k = 0; k < segments; k++) {
        const around = (2 * Math.PI * k) / segments;
        positions.push(
          center[0] + radius * Math.sin(polar) * Math.cos(around),
          center[1] + radius * Math.cos(polar),
          center[2] + radius * Math.sin(polar) * Math.sin(around)
        );
      }
    }
    positions.push(center[0], center[1] - radius, center[2]);
    const last = positions.length / 3 - 1;
    for (let k = 0; k < segments; k++) {
      indices.push(0, ring(1, k), ring(1, k + 1));
      indices.push(last, ring(rings - 1, k + 1), ring(rings - 1, k));
      for (let r = 1; r < rings - 1; r++) {
        indices.push(ring(r, k), ring(r + 1, k), ring(r, k + 1));
        indices.push(ring(r, k + 1), ring(r + 1, k), ring(r + 1, k + 1));
      }
    }
    return new ClipRegion(
      new Float32Array(positions),
      new Uint32Array(indices)
    );
  }
}

// prettier-ignore
const BOX_TRIANGLES = [
  0, 2, 1, 1, 2, 3, 4, 5, 6, 5, 7, 6,
  0, 1, 4, 1, 5, 4, 2, 6, 3, 3, 6, 7,
  0, 4, 2, 2, 4, 6, 1, 3, 5, 3, 7, 5,
];

function orientedBox(center: vec3, rotation: quat, size: vec3): ClipRegion {
  const positions = new Float32Array(24);
  for (let corner = 0; corner < 8; corner++) {
    const local = vec3.fromValues(
      ((corner & 1) - 0.5) * size[0],
      (((corner >> 1) & 1) - 0.5) * size[1],
      (((corner >> 2) & 1) - 0.5) * size[2]
    );
    vec3.transformQuat(local, local, rotation);
    vec3.add(local, local, center);
    positions.set(local, 3 * corner);
  }
  return new ClipRegion(positions, new Uint32Array(BOX_TRIANGLES));
}

/**
 * Checks that a mesh is closed and convex, and returns the planes of its
 * faces, facing out.
 */
function validate(positions: Float32Array, indices: Uint32Array): Plane[] {
  if (indices.length < 12 || indices.length % 3 !== 0) {
    throw new Error("A clip region needs a closed mesh of triangles");
  }
  const vertexCount = positions.length / 3;
  const at = (v: number) => positions.subarray(3 * v, 3 * v + 3) as vec3;
  const centroid = vec3.create();
  for (let v = 0; v < vertexCount; v++) vec3.add(centroid, centroid, at(v));
  vec3.scale(centroid, centroid, 1 / vertexCount);
  let size = 0;
  for (let v = 0; v < vertexCount; v++) {
    size = Math.max(size, vec3.distance(centroid, at(v)));
  }
  const tolerance = 1e-4 * size;

  // Closed: every edge is walked once in each direction.
  const edges = new Map<number, number>();
  const planes: Plane[] = [];
  const ab = vec3.create();
  const ac = vec3.create();
  for (let i = 0; i < indices.length; i += 3) {
    const corners = [indices[i], indices[i + 1], indices[i + 2]];
    for (let k = 0; k < 3; k++) {
      const from = corners[k];
      const to = corners[(k + 1) % 3];
      const key = from * vertexCount + to;
      edges.set(key, (edges.get(key) ?? 0) + 1);
    }
    vec3.subtract(ab, at(corners[1]), at(corners[0]));
    vec3.subtract(ac, at(corners[2]), at(corners[0]));
    const normal = vec3.cross(vec3.create(), ab, ac);
    if (vec3.length(normal) === 0) continue;
    vec3.normalize(normal, normal);
    let offset = vec3.dot(normal, at(corners[0]));
    // Facing out, whichever way the triangle is wound.
    if (vec3.dot(normal, centroid) > offset) {
      vec3.negate(normal, normal);
      offset = -offset;
    }
    planes.push({ normal, offset });
  }
  for (const [key, count] of edges) {
    const from = Math.floor(key / vertexCount);
    const to = key % vertexCount;
    if (count !== 1 || edges.get(to * vertexCount + from) !== 1) {
      throw new Error(
        "A clip region's mesh must be closed, with vertices shared between its triangles"
      );
    }
  }

  // Convex: no vertex is in front of any face.
  for (const plane of planes) {
    for (let v = 0; v < vertexCount; v++) {
      if (vec3.dot(plane.normal, at(v)) > plane.offset + tolerance) {
        throw new Error("A clip region's mesh must be convex");
      }
    }
  }
  return planes;
}
