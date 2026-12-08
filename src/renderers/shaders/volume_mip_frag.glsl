#version 300 es
#pragma inject_defines
precision highp float;

#include ./common/srgb_to_linear.glsl
#include ./common/volume_ray.glsl

layout (location = 0) out vec4 fragColor;

uniform mat4 u_model;

void main() {
    Ray ray = rayThroughVolume();
    limitRay(ray);

    // The maximum of each channel along the ray. Chunks are combined by
    // the layer's max blending, so samples are placed at fixed distances
    // in world space, measured from the ray's start on the near plane:
    // every chunk along a ray then samples the same points, however the
    // volume is chunked
    float worldPerT = length(mat3(u_model) * ray.direction);
    float spacing = u_relativeStepSize * min(u_voxelScale.x, min(u_voxelScale.y, u_voxelScale.z));
    // A sample at a face two chunks share may be taken by both, which a
    // maximum does not mind, but must not be left out by both
    const float slack = 1e-3;
    int first = int(ceil(worldPerT * ray.tEnter / spacing - 0.5 - slack));
    int last = int(floor(worldPerT * ray.tExit / spacing - 0.5 + slack));

    vec4 maxValues = vec4(0.0);
    for (int k = first; k <= last && k - first < 8192; k++) {
        float t = (float(k) + 0.5) * spacing / worldPerT;
        vec3 samplePoint = clamp(ray.origin + ray.direction * t + 0.5, 0.0, 1.0);
        maxValues = max(maxValues, sampleChannels(samplePoint));
        // Stop once every visible channel is at the top of its range
        if (all(greaterThanEqual(maxValues, u_visible))) break;
    }
    maxValues = clamp(maxValues, 0.0, 1.0);

    vec3 color = vec3(0.0);
    for (int ch = 0; ch < 4; ch++) {
        if (!bool(u_visible[ch])) continue;
        vec3 channelColor = bool(u_hasColorMap[ch])
            ? sampleColorMap(ch, maxValues[ch])
            : srgbToLinear(u_color[ch]) * maxValues[ch];
        color += channelColor * u_channelOpacity[ch];
    }
    fragColor = vec4(color, 1.0);
}
