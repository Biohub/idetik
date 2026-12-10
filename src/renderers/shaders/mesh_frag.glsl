#version 300 es

precision highp float;

layout (location = 0) out vec4 fragColor;

uniform float u_ambientStrength;
uniform float u_diffuseStrength;

const vec3 lightDirection = normalize(vec3(1.0, -1.0, 1.0));

in vec3 v_normalView;
in vec3 v_viewRay;
flat in highp vec3 v_color;

void main() {
    vec3 normal = normalize(v_normalView);
    normal = faceforward(normal, v_viewRay, normal);
    float diffuse = max(dot(normal, lightDirection), 0.0);
    float brightness = u_ambientStrength + u_diffuseStrength * diffuse;
    fragColor = vec4(v_color * brightness, 1.0);
}
