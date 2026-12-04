// Reads a voxel's label from a chunk's label tree, held in a texture of
// its words four to a texel (see src/data/labels/label_tree.ts for the
// format and Texture2D.createWithLabelTree for the layout).

// The texel holding the word at an address, a whole node when the address
// is a node's.
uvec4 labelTreeTexel(highp usampler2D words, uint address) {
    int texel = int(address >> 2u);
    int width = textureSize(words, 0).x;
    return texelFetch(words, ivec2(texel % width, texel / width), 0);
}

uint labelTreeWord(highp usampler2D words, uint address) {
    return labelTreeTexel(words, address)[address & 3u];
}

// WebGL2 has no bitCount.
uint labelTreePopcount(uint word) {
    word = word - ((word >> 1u) & 0x55555555u);
    word = (word & 0x33333333u) + ((word >> 2u) & 0x33333333u);
    return (((word + (word >> 4u)) & 0x0f0f0f0fu) * 0x01010101u) >> 24u;
}

// The label of one of a block's 64 cells.
uint labelTreeBlockLabel(highp usampler2D words, uint reference, uint cell) {
    uint code = reference & 7u;
    uint at = reference >> 3u;
    if (code == 7u) return 0u;
    if (code == 0u) return labelTreeWord(words, at);
    if (code == 4u) return labelTreeWord(words, at + cell);
    if (code == 1u) {
        // Two labels: the bits and both labels are one texel.
        uvec4 block = labelTreeTexel(words, at);
        uint bit = cell < 32u ? (block.x >> cell) & 1u : (block.y >> (cell - 32u)) & 1u;
        return bit == 0u ? block.z : block.w;
    }
    uint bits = 1u << (code - 1u);
    uint position = cell * bits;
    uint index = (labelTreeWord(words, at + (position >> 5u)) >> (position & 31u)) & ((1u << bits) - 1u);
    return labelTreeWord(words, at + 2u * bits + index);
}

// The number of levels of the tree of a chunk of the given size: the root
// covers a cube of 4^levels voxels a side.
uint labelTreeLevels(ivec3 size) {
    int longest = max(size.x, max(size.y, size.z));
    uint levels = 2u;
    for (int reach = 16; reach < longest; reach *= 4) levels++;
    return levels;
}

// The label at a voxel, and the edge of the cube of one label that the
// tree holds the voxel in: 4, 16, 64... voxels where a node's child is
// one label throughout, or 1 inside a block of 4^3 voxels that is not.
uint labelTreeCube(highp usampler2D words, uint levels, ivec3 voxel, out int edge) {
    uvec3 v = uvec3(voxel);
    uint node = 0u;
    uint level = levels;
    for (int i = 0; i < 16; i++) {
        uint shift = 2u * (level - 1u);
        uint child = ((v.x >> shift) & 3u) | (((v.y >> shift) & 3u) << 2u) | (((v.z >> shift) & 3u) << 4u);
        // [mixed mask low, mixed mask high, first child, uniform block]
        uvec4 n = labelTreeTexel(words, node);
        uint mask = child < 32u ? n.x : n.y;
        uint bit = child & 31u;
        if (((mask >> bit) & 1u) == 0u) {
            edge = 1 << int(shift);
            return labelTreeBlockLabel(words, n.w, child);
        }
        uint before = labelTreePopcount(mask & ((1u << bit) - 1u)) + (child < 32u ? 0u : labelTreePopcount(n.x));
        if (level == 2u) {
            edge = 1;
            uint cell = (v.x & 3u) | ((v.y & 3u) << 2u) | ((v.z & 3u) << 4u);
            return labelTreeBlockLabel(words, labelTreeWord(words, n.z + before), cell);
        }
        node = n.z + 4u * before;
        level--;
    }
    edge = 1;
    return 0u;
}

// The label at a voxel of a chunk of the given size.
uint labelTreeLabel(highp usampler2D words, ivec3 size, ivec3 voxel) {
    int edge;
    return labelTreeCube(words, labelTreeLevels(size), voxel, edge);
}
