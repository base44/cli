import { setTimeout as delay } from "node:timers/promises";
import {
  type LogStream,
  type LogStreamFilters,
  openLogStream,
  type StreamEvent,
} from "./stream-api.js";

const MAX_OVERLAP_IDS = 8192;

async function readNonPing(
  stream: LogStream,
): Promise<StreamEvent | undefined> {
  while (true) {
    const result = await stream.events.next().catch(() => undefined);
    if (!result || result.done) return;
    if (result.value.kind !== "ping") return result.value;
  }
}

// Both subscriptions see Redis publications in order. Wait for a common
// row before cutting over: ready alone doesn't drain the old HTTP response.
async function prepare(
  filters: LogStreamFilters,
  overlap: Overlap,
): Promise<LogStream | undefined> {
  const { signal } = overlap.controller;
  for (const wait of [0, 1000, 2000, 4000]) {
    if (signal.aborted || overlap.finished) return;
    if (wait) await delay(wait, undefined, { signal });
    const next = await openLogStream(filters, signal);
    if (next.kind === "refused") return;
    if (next.kind === "transient") continue;
    const timeout = setTimeout(next.abort, 10_000);
    const first = await readNonPing(next);
    clearTimeout(timeout);
    if (first?.kind !== "ready") {
      next.abort();
      if (first?.kind === "end" && !first.end.retriable) return;
      continue;
    }
    overlap.ready = true;
    const head = await readNonPing(next);
    if (head && head.kind !== "end") {
      if (head.kind === "log") {
        overlap.firstId = head.id;
        if (head.id && overlap.seen.has(head.id)) overlap.current.abort();
      }
      return { ...next, events: prepend(head, next.events) };
    }
    overlap.ready = false;
    next.abort();
    if (head && !head.end.retriable) return;
  }
}

async function* prepend(first: StreamEvent, rest: AsyncGenerator<StreamEvent>) {
  yield first;
  yield* rest;
}

interface Overlap {
  current: LogStream;
  seen: Set<string>;
  controller: AbortController;
  firstId?: string;
  ready: boolean;
  finished: boolean;
}

export async function* followHandoffs(
  stream: LogStream,
  filters: LogStreamFilters,
  onPossibleGap: () => void,
): AsyncGenerator<StreamEvent> {
  let previous = new Set<string>();
  while (true) {
    const overlap: Overlap = {
      current: stream,
      seen: new Set(),
      ready: false,
      controller: new AbortController(),
      finished: false,
    };
    let pending: ReturnType<typeof prepare> | undefined;
    let end: Extract<StreamEvent, { kind: "end" }> | undefined;
    try {
      for await (const event of stream.events) {
        if (event.kind === "end") {
          end = event;
          break;
        }
        if (event.kind === "rotate") {
          pending ??= prepare(filters, overlap).catch(() => undefined);
          continue;
        }
        if (event.kind === "log") {
          if (event.id && previous.delete(event.id)) continue;
          previous.clear();
          if (pending && !overlap.controller.signal.aborted) {
            if (!event.id || overlap.seen.size >= MAX_OVERLAP_IDS) {
              overlap.controller.abort();
            } else {
              overlap.seen.add(event.id);
            }
          }
        }
        yield event;
        if (overlap.firstId && overlap.seen.has(overlap.firstId)) break;
      }
    } catch {
      // Abort also interrupts a pending read when the successor catches up.
    } finally {
      overlap.finished = true;
      stream.abort();
      if (!overlap.ready || (end && !end.end.retriable)) {
        overlap.controller.abort();
      }
    }
    const next = !overlap.controller.signal.aborted && (await pending);
    if (!next) {
      if (end) yield end;
      return;
    }
    const quietExpiry =
      end?.end.reason === "stream_lifetime" && overlap.seen.size === 0;
    const caughtUp = overlap.firstId && overlap.seen.has(overlap.firstId);
    if (!caughtUp && !quietExpiry) onPossibleGap();
    previous = overlap.seen;
    stream = next;
  }
}
