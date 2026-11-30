// Highlight roll-off from the Khronos PBR Neutral tone mapper. Colors whose
// brightest channel is below the shoulder pass through unchanged. Brighter
// colors are scaled down to fit under 1.0, keeping their hue, and drift
// toward white the brighter they get.

vec3 toneMap(vec3 color) {
    const float shoulder = 0.8;
    const float desaturation = 0.15;

    float peak = max(color.r, max(color.g, color.b));
    if (peak < shoulder) return color;

    float headroom = 1.0 - shoulder;
    float compressedPeak =
        1.0 - headroom * headroom / (peak + headroom - shoulder);
    color *= compressedPeak / peak;

    float whiteness =
        1.0 - 1.0 / (desaturation * (peak - compressedPeak) + 1.0);
    return mix(color, vec3(compressedPeak), whiteness);
}
