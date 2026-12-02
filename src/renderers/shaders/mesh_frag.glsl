#version 300 es

precision highp float;

layout (location = 0) out vec4 fragColor;

uniform float u_ambientStrength;
uniform float u_diffuseStrength;
// Unit vector toward the light, or zero for a headlight at the camera.
uniform vec3 u_lightDirection;

in vec3 v_normal;
in vec3 v_normalView;
in vec3 v_viewRay;
flat in highp vec3 v_color;

void main() {
    bool headlight = u_lightDirection == vec3(0.0);
    float diffuse = headlight
        // Lit from the camera, on both sides.
        ? abs(dot(normalize(v_normalView), normalize(v_viewRay)))
        : max(dot(normalize(v_normal), u_lightDirection), 0.0);
    float brightness = u_ambientStrength + u_diffuseStrength * diffuse;
    fragColor = vec4(v_color * brightness, 1.0);
}
