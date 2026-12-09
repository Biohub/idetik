#version 300 es
#pragma inject_defines
precision highp float;

#include ./common/srgb_to_linear.glsl
#include ./common/volume_ray.glsl

layout (location = 0) out vec4 fragColor;

uniform bool u_debugShowDegenerateRays;
uniform float u_opacityMultiplier;
uniform float u_earlyTerminationAlpha;
uniform vec4 u_channelEmission;

vec3 getTextureSize() {
    if (bool(u_visible.x)) return vec3(textureSize(u_channel0Sampler, 0));
    else if (bool(u_visible.y)) return vec3(textureSize(u_channel1Sampler, 0));
    else if (bool(u_visible.z)) return vec3(textureSize(u_channel2Sampler, 0));
    else if (bool(u_visible.w)) return vec3(textureSize(u_channel3Sampler, 0));
    return vec3(1.0); // Ideally at least one channel should be visible
}

void main() {
    // Step 1 - calculate where the ray enters and exits the volume
    Ray ray = rayThroughVolume();

    if (u_debugShowDegenerateRays && (ray.tExit == ray.tEnter)) {
        fragColor = vec4(1.0, 0.0, 0.0, 1.0);
        return;
    }

    limitRay(ray);

    vec3 entryPoint = ray.origin + ray.direction * ray.tEnter;
    entryPoint = clamp(entryPoint + 0.5, 0.0, 1.0);
    vec3 exitPoint = ray.origin + ray.direction * ray.tExit;
    exitPoint = clamp(exitPoint + 0.5, 0.0, 1.0);

    // Step 2 - calculate the number of samples based on the length of the ray
    vec3 rayWithinModel = exitPoint - entryPoint;

    // Get texture dimensions and convert ray to voxel space
    vec3 textureSize = getTextureSize();
    vec3 rayInVoxels = rayWithinModel * textureSize;
    float rayLengthInVoxels = length(rayInVoxels);
    int numSamples = max(int(ceil(rayLengthInVoxels / u_relativeStepSize)), 1);
    vec3 stepIncrement = rayWithinModel / float(numSamples);

    // Calculate actual world-space step size for opacity correction.
    // This accounts for anisotropic voxels so brightness stays constant regardless
    // of viewing angle. For anisotropic voxels (e.g., 1x1x3 microns), rays along
    // different axes traverse different amounts of material per step.
    vec3 stepInWorldSpace = stepIncrement * textureSize * u_voxelScale;
    float worldSpaceStepSize = length(stepInWorldSpace);
    float intensityScale = u_opacityMultiplier * worldSpaceStepSize;

    // Step 3 - perform the ray marching and compositing in front to back order
    vec3 position = entryPoint;
    vec4 accumulatedColor = vec4(0.0);

    vec3 linearColors[4];
    for (int ch = 0; ch < 4; ch++) {
        linearColors[ch] = srgbToLinear(u_color[ch]);
    }

    vec3 sampleColor = vec3(0.0);
    float sampleAlpha, blendedSampleAlpha;
    for (int i = 0; i < numSamples && accumulatedColor.a < u_earlyTerminationAlpha; i++) {

        vec4 sampleValues = sampleChannels(position);
        // Combine color per channel
        for (int ch = 0; ch < 4; ch++) {
            if (!bool(u_visible[ch]) || sampleValues[ch] == 0.0) continue;
            sampleColor = linearColors[ch];

            if (bool(u_hasColorMap[ch])) {
                sampleColor = sampleColorMap(ch, sampleValues[ch]);
            }

            sampleAlpha = clamp(sampleValues[ch] * intensityScale * u_channelOpacity[ch], 0.0, 1.0);
            blendedSampleAlpha = (1.0 - accumulatedColor.a) * sampleAlpha;

            // Front-to-back compositing
            accumulatedColor.a += blendedSampleAlpha;
            accumulatedColor.rgb +=
                sampleColor * u_channelEmission[ch] * blendedSampleAlpha;
        }

        position += stepIncrement;
    }

    fragColor = accumulatedColor;
}
