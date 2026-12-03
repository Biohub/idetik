/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * The little of WebGPU that running compute passes over buffers needs: a
 * device, compiled pipelines, buffers that are destroyed together, and
 * dispatches large enough for millions of threads. WebGPU's own types are
 * not among the project's dependencies, so its objects are `any` here and
 * nowhere else.
 */

/** A dispatch of at least so many threads, 64 to a group. */
export type Dispatch = {
  x: number;
  y: number;
  /**
   * Threads per row. A dispatch is two-dimensional so that it can hold
   * more threads than one dimension allows; a shader numbers its thread
   * `id.x + id.y * stride`.
   */
  stride: number;
};

export function dispatchFor(threads: number): Dispatch {
  const groups = Math.max(1, Math.ceil(threads / 64));
  const x = Math.min(groups, 32768);
  return { x, y: Math.ceil(groups / x), stride: 64 * x };
}

/** Whether this browser has WebGPU. */
export function gpuComputeAvailable() {
  return typeof navigator !== "undefined" && "gpu" in navigator;
}

/** A device and the compute pipelines of a set of shaders. */
export class GpuCompute {
  private constructor(
    public readonly device: any,
    private readonly pipelines_: Record<string, any>,
    /** The largest buffer the device allows, in bytes. */
    public readonly maxBufferBytes: number
  ) {}

  /**
   * Requests a device and compiles the shaders, each with an entry point
   * `main`. Throws if WebGPU is missing or a shader does not compile,
   * which would otherwise only show as a pass that writes nothing.
   */
  public static async create(
    shaders: Record<string, string>
  ): Promise<GpuCompute> {
    const adapter = await (navigator as any).gpu?.requestAdapter({
      powerPreference: "high-performance",
    });
    if (!adapter) throw new Error("WebGPU is not available");
    const device = await adapter.requestDevice({
      requiredLimits: {
        maxBufferSize: adapter.limits.maxBufferSize,
        maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
      },
    });
    const pipelines: Record<string, any> = {};
    for (const [name, code] of Object.entries(shaders)) {
      const module = device.createShaderModule({ code });
      const info = await module.getCompilationInfo();
      const error = info.messages.find((m: any) => m.type === "error");
      if (error) throw new Error(`Shader "${name}": ${error.message}`);
      pipelines[name] = device.createComputePipeline({
        layout: "auto",
        compute: { module, entryPoint: "main" },
      });
    }
    return new GpuCompute(
      device,
      pipelines,
      Math.min(
        device.limits.maxBufferSize,
        device.limits.maxStorageBufferBindingSize
      )
    );
  }

  /** Buffers for one job, to be destroyed together when it ends. */
  public buffers(): GpuBuffers {
    return new GpuBuffers(this.device, this.maxBufferBytes);
  }

  /**
   * Queues one pass: the named pipeline over the buffers, bound in the
   * order of the shader's bindings. Returns the command encoder so that
   * copies can be added before it is submitted with {@link submit}.
   */
  public pass(name: string, buffers: any[], dispatch: Dispatch): any {
    const pipeline = this.pipelines_[name];
    const encoder = this.device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(
      0,
      this.device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: buffers.map((buffer, binding) => ({
          binding,
          resource: { buffer },
        })),
      })
    );
    pass.dispatchWorkgroups(dispatch.x, dispatch.y);
    pass.end();
    return encoder;
  }

  public submit(...encoders: any[]) {
    this.device.queue.submit(encoders.map((encoder) => encoder.finish()));
  }

  /** Resolves when everything submitted so far has run. */
  public done(): Promise<void> {
    return this.device.queue.onSubmittedWorkDone();
  }
}

/** The buffers of one job. */
export class GpuBuffers {
  private readonly live_: any[] = [];

  constructor(
    private readonly device_: any,
    private readonly maxBytes_: number
  ) {}

  private get usage() {
    return (globalThis as any).GPUBufferUsage;
  }

  private create(bytes: number, usage: number): any {
    const size = Math.max(4, Math.ceil(bytes / 4) * 4);
    if (size > this.maxBytes_) {
      throw new Error(
        `A ${Math.round(size / 1e6)} MB buffer is needed; this GPU allows ${Math.round(this.maxBytes_ / 1e6)} MB`
      );
    }
    const buffer = this.device_.createBuffer({ size, usage });
    this.live_.push(buffer);
    return buffer;
  }

  /** A buffer that shaders read and write. */
  public storage(bytes: number): any {
    const { STORAGE, COPY_DST, COPY_SRC } = this.usage;
    return this.create(bytes, STORAGE | COPY_DST | COPY_SRC);
  }

  /** A storage buffer holding the data. */
  public upload(data: Uint32Array | Float32Array): any {
    const buffer = this.storage(data.byteLength);
    this.device_.queue.writeBuffer(buffer, 0, data);
    return buffer;
  }

  /** A buffer for a shader's uniform struct, written with {@link write}. */
  public uniform(bytes: number): any {
    const { UNIFORM, COPY_DST } = this.usage;
    return this.create(bytes, UNIFORM | COPY_DST);
  }

  public write(buffer: any, data: Uint32Array | Int32Array) {
    this.device_.queue.writeBuffer(buffer, 0, data);
  }

  /** A buffer the host can read once a storage buffer is copied into it. */
  public readable(bytes: number): any {
    const { MAP_READ, COPY_DST } = this.usage;
    return this.create(bytes, MAP_READ | COPY_DST);
  }

  /** A readable buffer's contents, once the GPU has caught up. */
  public async read(buffer: any): Promise<ArrayBuffer> {
    await buffer.mapAsync(1);
    const copy = buffer.getMappedRange().slice(0);
    buffer.unmap();
    return copy;
  }

  public destroy() {
    for (const buffer of this.live_) buffer.destroy();
    this.live_.length = 0;
  }
}
