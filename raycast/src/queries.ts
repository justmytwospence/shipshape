import { useCachedPromise } from "@raycast/utils";
import { getSession } from "./config.ts";
import type { MagnitudeFilter, ServiceFilter, UpdateStage } from "./lib/types.ts";

/**
 * One hook per query. useCachedPromise namespaces its cache by the function's source text, so each
 * query needs its own literal function: a shared generic wrapper would make queries with equal
 * arguments overwrite each other.
 *
 * Errors are not toasted here: every view renders them in an empty view with the right action.
 */
const common = { keepPreviousData: true, onError: () => undefined } as const;

export function useInbox() {
  return useCachedPromise(async () => getSession().client.inbox(), [], common);
}

export function useScanStatus() {
  return useCachedPromise(async () => getSession().client.scanStatus(), [], common);
}

export function useUpdates(stage: UpdateStage, magnitude: MagnitudeFilter, q: string) {
  return useCachedPromise(
    async (s: UpdateStage, m: MagnitudeFilter, query: string) =>
      getSession().client.listUpdates({ stage: s, magnitude: m, q: query }),
    [stage, magnitude, q],
    common,
  );
}

export function useUpdateDetail(id: number | undefined) {
  return useCachedPromise(
    async (updateId: number | undefined) => getSession().client.getUpdate(updateId as number),
    [id],
    {
      ...common,
      execute: id !== undefined,
    },
  );
}

export function useServices(filter: ServiceFilter) {
  return useCachedPromise(
    async (f: ServiceFilter) => getSession().client.listServices({ filter: f }),
    [filter],
    common,
  );
}

export function useServiceDetail(key: { stack: string; service: string } | undefined) {
  return useCachedPromise(
    async (stack: string | undefined, service: string | undefined) =>
      getSession().client.getService(stack as string, service as string),
    [key?.stack, key?.service],
    { ...common, execute: key !== undefined },
  );
}

export function useActivity(kind: string, problems: boolean, q: string) {
  return useCachedPromise(
    async (k: string, p: boolean, query: string) => getSession().client.activity({ kind: k, problems: p, q: query }),
    [kind, problems, q],
    common,
  );
}

export function useSecurity() {
  return useCachedPromise(
    async () => {
      const { client } = getSession();
      const [exposures, incidents] = await Promise.all([client.exposures(), client.incidents()]);
      return { exposures, incidents };
    },
    [],
    common,
  );
}

export function useMenuBarInbox() {
  return useCachedPromise(
    async () => {
      const inbox = await getSession().client.inbox();
      return inbox;
    },
    [],
    common,
  );
}
