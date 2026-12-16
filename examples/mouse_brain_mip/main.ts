import GUI from "lil-gui";
import {
  ChannelProps,
  Idetik,
  OmeZarrImageSource,
  OrbitControls,
  PerspectiveCamera,
  VolumeLayer,
  createExplorationPolicy,
  Viewport,
} from "idetik";

// A whole mouse brain imaged with exaSPIM light-sheet microscopy: a 7-level
// Zarr v2 pyramid of 21,041 × 40,660 × 66,934 voxels at 1 × 0.75 × 0.75 µm,
// streamed from the Allen Institute for Neural Dynamics open-data bucket.
// Dataset exaSPIM_822177_2026-04-24_17-36-07, CC BY 4.0:
// https://registry.opendata.aws/allen-nd-open-data
const url =
  "https://aind-open-data.s3.amazonaws.com/exaSPIM_822177_2026-04-24_17-36-07_processed_2026-05-04_09-30-27/fusion/fused.zarr/";
const source = await OmeZarrImageSource.fromHttp({ url });

const dims = source.getDimensions();
const axisRange = (axis: "x" | "y" | "z"): readonly [number, number] => {
  const d = dims[axis]!.lods[0];
  return [d.translation, d.translation + d.size * d.scale] as const;
};
const [xMin, xMax] = axisRange("x");
const [yMin, yMax] = axisRange("y");
const [zMin, zMax] = axisRange("z");
const center: [number, number, number] = [
  (xMin + xMax) / 2,
  (yMin + yMax) / 2,
  (zMin + zMax) / 2,
];

const channelProps: ChannelProps[] = [
  { color: "#00e5ff", opacity: 1, emission: 1, contrastLimits: [6, 30] },
];

const volumeLayer = new VolumeLayer({
  source,
  sliceCoords: { t: 0, c: [0] },
  policy: createExplorationPolicy({
    lod: { min: dims.numLods - 1, max: dims.numLods - 1 },
  }),
  channelProps: structuredClone(channelProps),
  renderMode: "mip",
});

const diagonal = Math.hypot(xMax - xMin, yMax - yMin, zMax - zMin);
const camera = new PerspectiveCamera({
  near: diagonal / 1000,
  far: diagonal * 10,
});

const canvas = document.querySelector<HTMLCanvasElement>("#canvas")!;
const idetik = new Idetik({
  canvas,
  viewports: [
    new Viewport({
      domElement: canvas,
      camera,
      cameraControls: new OrbitControls(camera, {
        radius: 0.6 * diagonal,
        yaw: 0,
        pitch: 0,
        target: center,
        up: [0, 0, 1],
      }),
      layers: [volumeLayer],
    }),
  ],
});

idetik.start();

const gui = new GUI({ width: 320, closeFolders: true }).close();

const channel = channelProps[0];
const updateChannels = () => {
  const [min, max] = channel.contrastLimits!;
  if (min < max) volumeLayer.setChannelProps(structuredClone(channelProps));
};
gui.addColor(channel, "color").name("Color").onChange(updateChannels);
gui
  .add(channel.contrastLimits!, "0")
  .name("Contrast Min")
  .onChange(updateChannels);
gui
  .add(channel.contrastLimits!, "1")
  .name("Contrast Max")
  .onChange(updateChannels);
