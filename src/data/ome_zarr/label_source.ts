import { Location, FetchStore } from "zarrita";
import WebFileSystemStore from "../zarr/web_file_system_store";
import {
  OmeZarrImageSource,
  type FileSystemOmeZarrImageSourceProps,
  type HttpOmeZarrImageSourceProps,
} from "./image_source";

/**
 * An OME-Zarr label image, held in memory in a compact form.
 *
 * Label images are mostly large regions of one label. A label source
 * keeps each chunk as a label tree, which is much smaller than the
 * chunk's voxels and can still be read one voxel at a time, on the CPU
 * and in shaders. Nothing changes on disk: chunks are encoded in the
 * workers after they are decoded.
 *
 * Layers that draw image values, such as {@link ImageLayer} and
 * {@link VolumeLayer}, cannot read a label source; open the same image
 * with {@link OmeZarrImageSource} for those.
 *
 * Labels are read as unsigned 32-bit integers.
 *
 * ```ts
 * const source = await OmeZarrLabelSource.fromHttp({
 *   url: "https://example.com/labels.ome.zarr",
 * });
 * ```
 *
 * The format is described in `src/data/labels/label_tree.ts`.
 *
 * @group Data Loading
 */
export class OmeZarrLabelSource extends OmeZarrImageSource {
  /** Chunks are held as label trees. */
  public readonly chunkEncoding = "label_tree";

  /**
   * Opens an OME-Zarr label image over HTTP(S).
   *
   * @param props - The store url and optional version.
   */
  public static override async fromHttp(
    props: HttpOmeZarrImageSourceProps
  ): Promise<OmeZarrLabelSource> {
    const location = new Location(new FetchStore(props.url));
    const loader = await OmeZarrImageSource.openLoader(
      location,
      props.version,
      "label_tree"
    );
    return new OmeZarrLabelSource({ location, version: props.version, loader });
  }

  /**
   * Opens an OME-Zarr label image from a local directory. See
   * {@link OmeZarrImageSource.fromFileSystem}.
   *
   * @param props - The directory handle, optional version, and path.
   */
  public static override async fromFileSystem(
    props: FileSystemOmeZarrImageSourceProps
  ): Promise<OmeZarrLabelSource> {
    const location = new Location(
      new WebFileSystemStore(props.directory),
      props.path
    );
    const loader = await OmeZarrImageSource.openLoader(
      location,
      props.version,
      "label_tree"
    );
    return new OmeZarrLabelSource({ location, version: props.version, loader });
  }
}
