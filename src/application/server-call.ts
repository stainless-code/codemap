import { AsyncLocalStorage } from "node:async_hooks";

import type { ResolvedCodemapConfig } from "../config";
import { serverStopSignal } from "./server-indexing";
import type { SearchRequest, SearchResult } from "./text-search";

const serverCall = new AsyncLocalStorage<AbortSignal>();

export function runServerCall<T>(
  cancelled: AbortSignal,
  answer: () => Promise<T>,
): Promise<T> {
  const stopped = serverStopSignal();
  const signal = stopped ? AbortSignal.any([cancelled, stopped]) : cancelled;
  return serverCall.run(signal, answer);
}

export function throwIfCallEnded(): void {
  serverCall.getStore()?.throwIfAborted();
}

export async function searchForCaller(
  config: ResolvedCodemapConfig,
  request: SearchRequest,
): Promise<SearchResult> {
  const { searchText, searchTextInServer } =
    await import("./text-search-process");
  const signal = serverCall.getStore();
  return signal === undefined
    ? searchText(config, request)
    : searchTextInServer(config, request, signal);
}
