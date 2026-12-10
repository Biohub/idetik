#version 300 es

precision highp float;

uniform highp sampler2D u_sceneSampler;

uniform vec2 u_viewportOrigin;
uniform float u_exposure;
uniform float u_threshold;

layout (location = 0) out vec4 fragColor;

vec3 brightPart(ivec2 pixel) {
    vec3 color = texelFetch(u_sceneSampler, pixel, 0).rgb;

    if (any(isnan(color)) || any(isinf(color))) return vec3(0.0);

    color *= u_exposure;
    float brightness = max(color.r, max(color.g, color.b));
    return color * max(brightness - u_threshold, 0.0) / max(brightness, 1e-5);
}

void main() {
    ivec2 pixel = ivec2(u_viewportOrigin) + 2 * ivec2(gl_FragCoord.xy);

    vec3 color =
        brightPart(pixel) +
        brightPart(pixel + ivec2(1, 0)) +
        brightPart(pixel + ivec2(0, 1)) +
        brightPart(pixel + ivec2(1, 1));

    fragColor = vec4(color * 0.25, 1.0);
}
