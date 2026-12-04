// Colors a label as the label color map says: the lookup table's color
// for a label it holds, else a color from the cycle. DATA_TYPE is the
// type of the labels.

uniform mediump sampler2D u_colorCycleSampler;
uniform highp usampler2D u_colorLookupTableSampler;

vec4 unpackRgba(uint packed) {
    uint r = (packed >> 24u) & 0xFFu;
    uint g = (packed >> 16u) & 0xFFu;
    uint b = (packed >> 8u) & 0xFFu;
    uint a = packed & 0xFFu;
    return vec4(float(r), float(g), float(b), float(a)) / 255.0;
}

vec4 labelColor(DATA_TYPE label) {
    uint mapLength = uint(textureSize(u_colorLookupTableSampler, 0).x);
    for (uint i = 0u; i < mapLength; ++i) {
        uint key = texelFetch(u_colorLookupTableSampler, ivec2(i, 0), 0).r;
        // int(key) round-trips negative labels via two's complement.
        if (label == DATA_TYPE(key)) {
            return unpackRgba(texelFetch(u_colorLookupTableSampler, ivec2(i, 1), 0).r);
        }
    }
    uint cycleLength = uint(textureSize(u_colorCycleSampler, 0).x);
    uint index = uint(label - DATA_TYPE(1)) % cycleLength;
    return texelFetch(u_colorCycleSampler, ivec2(index, 0), 0);
}
