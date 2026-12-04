#version 300 es
#pragma inject_defines

#include ./common/srgb_to_linear.glsl

layout (location = 0) in vec3 a_position;
layout (location = 1) in vec3 a_normal;

uniform mat4 u_projection;
uniform mat4 u_modelView;
uniform mat4 u_model;

#if defined LABEL_COLORS
// A label per vertex, colored through a label color map.
layout (location = 9) in highp uint a_label;
uniform mediump sampler2D u_colorCycleSampler;
uniform highp usampler2D u_colorLookupTableSampler;
#else
uniform vec3 u_color;
#endif

#if !defined DEPTH_ONLY
out vec3 v_normal;
flat out highp vec3 v_color;
#endif

#if defined LABEL_COLORS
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
#endif

void main() {
#if defined LABEL_COLORS
    vec4 color = labelColor(a_label);
    if (color.a == 0.0) {
        // A fully transparent color hides the label: its vertices go
        // outside the clip volume, so none of its triangles are drawn.
        gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
        return;
    }
#endif
#if !defined DEPTH_ONLY
#if defined LABEL_COLORS
    v_color = srgbToLinear(color.rgb);
#else
    v_color = srgbToLinear(u_color);
#endif
    v_normal = transpose(inverse(mat3(u_model))) * a_normal;
#endif
    gl_Position = u_projection * u_modelView * vec4(a_position, 1.0);
}
