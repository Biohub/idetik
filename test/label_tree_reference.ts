import { labelTreeLevels, type LabelVec3 } from "@/data/labels/label_tree";

/**
 * A label tree encoder written to be read, not to be fast: it builds the
 * tree as nested arrays by recursion, then writes it out. The encoder in
 * src/data/labels/label_tree.ts is checked against it. See that file for
 * the format.
 */
type Tree = number | Tree[]; // One label, or 64 children.

export function encodeLabelTreeReference(
  data: ArrayLike<number>,
  size: LabelVec3
): Uint32Array {
  const [sx, sy, sz] = size;
  // The cube of 4^level voxels a side at (x, y, z): its one label, or its
  // 64 children. Voxels past the chunk are background.
  const build = (level: number, x: number, y: number, z: number): Tree => {
    if (level === 0) {
      const inside = x < sx && y < sy && z < sz;
      return inside ? data[x + sx * (y + sy * z)] >>> 0 : 0;
    }
    const edge = 4 ** (level - 1);
    const children = Array.from({ length: 64 }, (_, c) =>
      build(
        level - 1,
        x + edge * (c & 3),
        y + edge * ((c >> 2) & 3),
        z + edge * (c >> 4)
      )
    );
    const uniform = children.every((child) => child === children[0]);
    return uniform && typeof children[0] === "number" ? children[0] : children;
  };
  const levels = labelTreeLevels(size);
  const root = build(levels, 0, 0, 0);
  if (root === 0) return new Uint32Array(0);

  // The nodes in the order they are written: the root, then each level in
  // turn, a node's mixed children together. A cube of 4^3 voxels is not a
  // node, so the nodes of level 2 add none.
  const nodes = [
    {
      level: levels,
      children: typeof root === "number" ? Array<Tree>(64).fill(root) : root,
    },
  ];
  for (const { level, children } of nodes) {
    if (level === 2) continue;
    for (const child of children) {
      if (typeof child !== "number")
        nodes.push({ level: level - 1, children: child });
    }
  }
  const mixed = (children: Tree[]) =>
    children.filter((child) => typeof child !== "number") as number[][];
  const refCount = nodes.reduce(
    (sum, node) => sum + (node.level === 2 ? mixed(node.children).length : 0),
    0
  );
  const blocksStart = 4 * Math.ceil((4 * nodes.length + refCount) / 4);

  // A reference to the block of 64 cells' labels, written once.
  const out = new Array<number>(blocksStart).fill(0);
  const written = new Map<string, number>();
  const reference = (cells: number[]): number => {
    const labels = [...new Set(cells)];
    if (labels.length === 1 && labels[0] === 0) return 7;
    const code =
      labels.length === 1
        ? 0
        : labels.length <= 2
          ? 1
          : labels.length <= 4
            ? 2
            : labels.length <= 16
              ? 3
              : 4;
    let words: number[];
    if (code === 0) words = [labels[0], 0, 0, 0];
    else if (code === 4) words = cells;
    else {
      const bits = 1 << (code - 1);
      words = new Array<number>(2 * bits + (1 << bits)).fill(0);
      cells.forEach((label, cell) => {
        words[(cell * bits) >> 5] =
          (words[(cell * bits) >> 5] |
            (labels.indexOf(label) << ((cell * bits) & 31))) >>>
          0;
      });
      labels.forEach((label, i) => (words[2 * bits + i] = label));
    }
    const key = `${code}:${words}`;
    if (!written.has(key)) {
      written.set(key, (out.length << 3) | code);
      out.push(...words);
    }
    return written.get(key)!;
  };

  let nextNode = 4; // The root's first child follows the root.
  let nextRef = 4 * nodes.length;
  nodes.forEach(({ level, children }, i) => {
    const isMixed = children.map((child) => typeof child !== "number");
    const bit = (from: number) =>
      isMixed
        .slice(from, from + 32)
        .reduce((mask, on, c) => (on ? (mask | (1 << c)) >>> 0 : mask), 0);
    // Mixed children's cells take a label the block already has.
    const filler =
      (children.find((child) => typeof child === "number") as
        | number
        | undefined) ?? 0;
    const cells = children.map((child) =>
      typeof child === "number" ? child : filler
    );
    const count = mixed(children).length;
    out.splice(
      4 * i,
      4,
      bit(0),
      bit(32),
      level > 2 ? nextNode : nextRef,
      reference(cells)
    );
    if (level > 2) nextNode += 4 * count;
    else
      for (const voxels of mixed(children)) out[nextRef++] = reference(voxels);
  });
  return Uint32Array.from(out);
}
