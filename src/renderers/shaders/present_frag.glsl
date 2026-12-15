#version 300 es

precision highp float;

#include ./common/tone_mapping.glsl

uniform highp sampler2D u_sceneSampler;
uniform highp sampler2D u_bloomSampler;
uniform bool u_hdr;
uniform float u_exposure;
uniform float u_bloomIntensity;
uniform vec2 u_bloomSize;

in vec2 v_uv;

layout (location = 0) out vec4 fragColor;

vec3 linearToSrgb(vec3 color) {
    color = clamp(color, 0.0, 1.0);
    return mix(
        color * 12.92,
        1.055 * pow(color, vec3(1.0 / 2.4)) - 0.055,
        greaterThan(color, vec3(0.0031308))
    );
}

vec3 toDisplay(vec3 color) {
    if (u_hdr) color = toneMap(color);
    return linearToSrgb(color);
}

void main() {
    vec4 sceneColor = texelFetch(u_sceneSampler, ivec2(gl_FragCoord.xy), 0);
    float alpha = min(sceneColor.a, 1.0);

    vec3 linearColor = sceneColor.rgb;
    if (u_hdr) linearColor *= u_exposure;

    vec3 displayColor = alpha > 0.0
        ? toDisplay(linearColor / alpha) * alpha
        : vec3(0.0);

    if (u_bloomIntensity > 0.0) {
        vec2 texel = min(v_uv * u_bloomSize, u_bloomSize - 0.5);
        vec2 uv = texel / vec2(textureSize(u_bloomSampler, 0));

        vec3 bloom = texture(u_bloomSampler, uv).rgb * u_bloomIntensity;
        displayColor += toDisplay(linearColor + bloom) - toDisplay(linearColor);

        float peak = max(displayColor.r, max(displayColor.g, displayColor.b));
        alpha = max(alpha, peak);
    }

    fragColor = vec4(displayColor, alpha);
}
