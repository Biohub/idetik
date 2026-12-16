import { Chunk } from "./chunk";
import { Logger } from "../utilities/logger";

type LoaderFn = (signal: AbortSignal) => Promise<void>;

export function comparePriority(a: Chunk, b: Chunk) {
  const priorityA = a.priority ?? Number.MAX_SAFE_INTEGER;
  const priorityB = b.priority ?? Number.MAX_SAFE_INTEGER;

  if (priorityA === priorityB) {
    return (
      (a.orderKey ?? Number.MAX_SAFE_INTEGER) -
      (b.orderKey ?? Number.MAX_SAFE_INTEGER)
    );
  }

  return priorityA - priorityB;
}

export class ChunkQueue {
  private readonly maxConcurrent_: number;
  private readonly pending_ = new Map<Chunk, LoaderFn>();
  private readonly running_ = new Map<
    Chunk,
    { controller: AbortController; promise: Promise<void> }
  >();

  constructor(maxConcurrent: number) {
    this.maxConcurrent_ = Math.max(1, maxConcurrent);
  }

  public enqueue(chunk: Chunk, fn: LoaderFn) {
    if (this.has(chunk)) return;
    this.pending_.set(chunk, fn);
  }

  public has(chunk: Chunk): boolean {
    return this.pending_.has(chunk) || this.running_.has(chunk);
  }

  public flush() {
    this.pump();
  }

  public cancel(chunk: Chunk) {
    if (this.pending_.delete(chunk)) {
      Logger.debug("ChunkQueue", "Cancelled pending request");
      return;
    }

    const running = this.running_.get(chunk);
    if (running) {
      running.controller.abort();
      Logger.debug("ChunkQueue", "Cancelled fetch request");
    }
  }

  public get pendingCount() {
    return this.pending_.size;
  }

  public get runningCount() {
    return this.running_.size;
  }

  private pump() {
    while (this.running_.size < this.maxConcurrent_ && this.pending_.size > 0) {
      const chunk = this.highestPriorityPending();
      const fn = this.pending_.get(chunk)!;
      this.pending_.delete(chunk);
      this.start(chunk, fn);
    }
  }

  // A linear scan per free slot is cheaper than sorting a large backlog to
  // start a few requests. Priorities change every frame, so they are read
  // fresh. Ties go to the earliest enqueued chunk.
  private highestPriorityPending(): Chunk {
    let best: Chunk | undefined;
    for (const chunk of this.pending_.keys()) {
      if (best === undefined || comparePriority(chunk, best) < 0) best = chunk;
    }
    return best!;
  }

  private start(chunk: Chunk, fn: LoaderFn) {
    chunk.state = "loading";

    const controller = new AbortController();
    const promise = Promise.resolve()
      .then(() => fn(controller.signal))
      .then(
        () => {
          if (chunk.state === "loading") chunk.state = "loaded";
        },
        (err) => {
          if (chunk.state === "loading") chunk.state = "unloaded";
          if (err.name !== "AbortError") {
            Logger.error("ChunkQueue", String(err));
          }
        }
      )
      .finally(() => {
        this.running_.delete(chunk);
        this.pump();
      });

    this.running_.set(chunk, { controller, promise });
  }
}
