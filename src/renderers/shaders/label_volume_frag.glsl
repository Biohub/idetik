#version 300 es
#pragma inject_defines

// Draws the labels of a chunk as surfaces by tracing a ray through its
// label tree. The chunk is drawn as a box, back faces only, so each pixel
// runs once with the ray ending at the fragment. The ray stops at the
// first voxel whose label has a color, and its depth is written, so
// chunks and other layers hide each other correctly.
//
// A ray crosses each cube of one label in a single step: the tree lookup
// that finds a voxel's label also finds the size of the cube around it.

precision highp float;
precision highp int;

#include ./common/srgb_to_linear.glsl
#include ./common/label_tree.glsl

#if !defined DEPTH_ONLY
layout (location = 0) out vec4 fragColor;
uniform float u_ambientStrength;
uniform float u_diffuseStrength;
uniform mat4 u_model;
// A fixed light from above, in world space, as the mesh shader has.
const vec3 LIGHT_DIRECTION = vec3(0.0, -0.70710678, 0.70710678);
#endif

// The chunk's label tree, and its size in voxels. The chunk's box is the
// unit cube centered on the origin in model space.
uniform highp usampler2D u_words;
uniform vec3 u_chunkSize;
// 1 on the sides of the chunk where the image ends, low then high.
uniform vec3 u_endsLow;
uniform vec3 u_endsHigh;

uniform mediump sampler2D u_colorCycleSampler;
uniform highp usampler2D u_colorLookupTableSampler;

uniform mat4 u_projection;
uniform mat4 u_modelView;
uniform highp vec3 u_cameraPositionModel;

in highp vec3 v_positionModel;
flat in highp vec3 v_parallelRay;

const int MAX_STEPS = 2048;
// Far enough past a voxel's face to be inside the next voxel.
const float NUDGE_VOXELS = 1e-3;
// The depth pass is drawn a little further away, so that the color pass
// at the same depth is not rejected.
const float DEPTH_PASS_OFFSET = 4.0 / 16777216.0;

vec4 unpackRgba(uint packed) {
    uint r = (packed >> 24u) & 0xFFu;
    uint g = (packed >> 16u) & 0xFFu;
    uint b = (packed >> 8u) & 0xFFu;
    uint a = packed & 0xFFu;
    return vec4(float(r), float(g), float(b), float(a)) / 255.0;
}

// The same rules as the label image shader: the lookup table's color for
// a label it holds, else a color from the cycle.
vec4 labelColor(uint label) {
    uint mapLength = uint(textureSize(u_colorLookupTableSampler, 0).x);
    for (uint i = 0u; i < mapLength; ++i) {
        if (texelFetch(u_colorLookupTableSampler, ivec2(i, 0), 0).r == label) {
            return unpackRgba(texelFetch(u_colorLookupTableSampler, ivec2(i, 1), 0).r);
        }
    }
    uint cycleLength = uint(textureSize(u_colorCycleSampler, 0).x);
    return texelFetch(u_colorCycleSampler, ivec2((label - 1u) % cycleLength, 0), 0);
}

#if !defined DEPTH_ONLY
// The normal at a voxel, in voxel coordinates: a Sobel filter over the 26
// voxels around it, each counting when it does not hold the label. Past
// the end of the image there is no label. Past a face shared with another
// chunk, whose labels this chunk cannot read, the chunk's last voxels are
// repeated.
vec3 normalAt(ivec3 voxel, uint label, int widthBits, uint levels, ivec3 size) {
    vec3 away = vec3(0.0);
    for (int z = -1; z <= 1; z++) {
        for (int y = -1; y <= 1; y++) {
            for (int x = -1; x <= 1; x++) {
                ivec3 offset = ivec3(x, y, z);
                if (offset == ivec3(0)) continue;
                ivec3 near = voxel + offset;
                vec3 below = vec3(lessThan(near, ivec3(0)));
                vec3 above = vec3(greaterThanEqual(near, size));
                bool pastTheEnd = dot(below, u_endsLow) + dot(above, u_endsHigh) > 0.0;
                int unused;
                uint other = pastTheEnd
                    ? 0u
                    : labelTreeCube(u_words, widthBits, levels, clamp(near, ivec3(0), size - 1), unused);
                if (other == label) continue;
                // Along each axis a neighbor counts 4, 2 or 1 by how
                // close it is on the other two.
                vec3 closeness = 2.0 - abs(vec3(offset));
                away += vec3(offset) * closeness.yzx * closeness.zxy;
            }
        }
    }
    return away;
}
#endif

void main() {
    ivec3 size = ivec3(u_chunkSize);
    uint levels = labelTreeLevels(size);
    int widthBits = labelTreeWidthBits(u_words);

    // The ray in voxel coordinates, where voxel i fills [i, i + 1). It
    // ends at this fragment, at t = 1.
    vec3 end = (v_positionModel + 0.5) * u_chunkSize;
    vec3 origin = (u_cameraPositionModel + 0.5) * u_chunkSize;
    if (v_parallelRay != vec3(0.0)) {
        // Parallel rays start outside the chunk's box.
        origin = end - normalize(v_parallelRay * u_chunkSize) * 2.0 * length(u_chunkSize);
    }
    vec3 direction = end - origin;
    vec3 reciprocal = 1.0 / direction;
    vec3 toLow = -origin * reciprocal;
    vec3 toHigh = (u_chunkSize - origin) * reciprocal;
    vec3 entries = min(toLow, toHigh);
    float t = max(max(entries.x, entries.y), max(entries.z, 0.0));
    // The axis of the face the ray last crossed.
    int axis = entries.x > entries.y
        ? (entries.x > entries.z ? 0 : 2)
        : (entries.y > entries.z ? 1 : 2);
    float nudge = NUDGE_VOXELS / length(direction);

    uint label = 0u;
    vec4 color = vec4(0.0);
    ivec3 voxel = ivec3(0);
    for (int i = 0; i < MAX_STEPS && t < 1.0; i++) {
        vec3 point = origin + direction * (t + nudge);
        voxel = clamp(ivec3(floor(point)), ivec3(0), size - 1);
        int edge;
        label = labelTreeCube(u_words, widthBits, levels, voxel, edge);
        if (label != 0u) {
            // A label whose color is fully transparent is not drawn.
            color = labelColor(label);
            if (color.a > 0.0) break;
            label = 0u;
        }
        // Leave the cube by the nearest of its far faces.
        vec3 low = vec3((voxel / edge) * edge);
        vec3 exits = (mix(low, low + float(edge), step(0.0, direction)) - origin) * reciprocal;
        axis = exits.x <= exits.y
            ? (exits.x <= exits.z ? 0 : 2)
            : (exits.y <= exits.z ? 1 : 2);
        t = max(min(exits.x, min(exits.y, exits.z)), t + nudge);
    }
    if (label == 0u) discard;

    vec3 hitModel = (origin + direction * t) / u_chunkSize - 0.5;
    vec4 hitClip = u_projection * u_modelView * vec4(hitModel, 1.0);
    float depth = 0.5 * hitClip.z / hitClip.w + 0.5;

#if defined DEPTH_ONLY
    gl_FragDepth = depth + DEPTH_PASS_OFFSET;
#else
    gl_FragDepth = depth;

    // Where the neighbors give no direction, the face that was hit does.
    vec3 away = normalAt(voxel, label, widthBits, levels, size);
    if (away == vec3(0.0)) away[axis] = -sign(direction[axis]);
    // Voxel coordinates are model coordinates times the chunk's size.
    mat3 toWorld = mat3(u_model);
    vec3 normal = normalize(transpose(inverse(toWorld)) * (away * u_chunkSize));
    vec3 ray = toWorld * (direction / u_chunkSize);
    normal = faceforward(normal, ray, normal);
    float diffuse = max(dot(normal, LIGHT_DIRECTION), 0.0);
    float brightness = u_ambientStrength + u_diffuseStrength * diffuse;
    fragColor = vec4(srgbToLinear(color.rgb) * brightness, 1.0);
#endif
}
