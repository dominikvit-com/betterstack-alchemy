/**
 * Better Stack pagination -- hand-written.
 *
 * Every Better Stack list takes `page` (from 1) and `per_page`, and answers
 * a `pagination` object beside the items whose `next` is the URL of the next
 * page (`https://uptime.betterstack.com/api/v3/monitors?page=2&per_page=50`)
 * or `null` on the last one. {@link paginateNextPage} sends that URL's `page`
 * value as the next request's `page`, keeping every other input member (the
 * filters, `perPage`, `teamId`) as the caller gave it.
 *
 * The generated operations' `.pages()` / `.items()` run it:
 *
 * ```ts
 * const all = yield* Incidents.listMonitor.items({ perPage: 100 }).pipe(Stream.runCollect);
 * ```
 */
import * as Pagination from "@distilled.cloud/core/pagination";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

/** The `inputToken` query value of a next-page URL, as a number when it is one. */
const cursorOf = (url: string, inputToken: string): string | number | undefined => {
  // `URL.parse` returns null for a malformed URL, which ends the stream.
  const value = URL.parse(url, "http://_")?.searchParams.get(inputToken);
  if (value === null || value === undefined || value === "") return undefined;
  return /^\d+$/.test(value) ? Number(value) : value;
};

/**
 * Follows the next-page URL at `outputToken` by sending its `inputToken`
 * query value as the next request's `inputToken`. Stops when the URL is
 * absent, malformed, carries no page, or repeats the page just requested.
 */
export const paginateNextPage: Pagination.PaginationStrategy = (operation, input, pagination) => {
  const { inputToken, outputToken } = pagination;
  if (!inputToken || !outputToken) {
    return Pagination.missingPaginationConfig(
      "Better Stack pagination requires inputToken and outputToken",
    );
  }
  return Stream.paginate(input, (request) =>
    Effect.map(operation(request), (page) => {
      const next = Option.fromNullishOr(
        Pagination.getPath(page, outputToken) as string | null | undefined,
      ).pipe(
        Option.flatMap((url) => Option.fromNullishOr(cursorOf(url, inputToken))),
        Option.filter((cursor) => cursor !== request[inputToken]),
        Option.map((cursor) => ({ ...request, [inputToken]: cursor })),
      );
      return [[page], next] as const;
    }),
  );
};

/**
 * Page-number lists that answer a total instead of a next link (Better Stack
 * Cloud: `page` / `per_page`, at most 1000 per page, and `meta.total`).
 *
 * Requests page 1 (or the caller's `inputToken`), then the next page number,
 * and stops at the first of: an empty page, or the total at `outputToken`
 * reached -- or, for a response without a total, a short page (shorter than
 * the caller's `pageSize` member, or than the first page when the caller left
 * the page size to the server).
 */
export const paginatePageTotal: Pagination.PaginationStrategy = (operation, input, pagination) => {
  const { inputToken, outputToken, items, pageSize } = pagination;
  if (!inputToken || !outputToken || !items) {
    return Pagination.missingPaginationConfig(
      "Better Stack page-number pagination requires inputToken, outputToken and items",
    );
  }
  const asked = pageSize === undefined ? undefined : input[pageSize];
  const start = Number(input[inputToken] ?? 1);
  interface State {
    readonly page: number;
    readonly seen: number;
    readonly size: number | undefined;
  }
  const initial: State = {
    page: Number.isFinite(start) && start >= 1 ? start : 1,
    seen: 0,
    size: undefined,
  };
  return Stream.paginate(initial, (state: State) =>
    Effect.map(operation({ ...input, [inputToken]: state.page }), (page) => {
      const got = Pagination.getItems(page, items).length;
      const total = Pagination.getPath(page, outputToken);
      const seen = state.seen + got;
      const size = typeof asked === "number" ? asked : (state.size ?? got);
      // With a total, the total decides: a server that caps `per_page` (Cloud
      // at 1000) answers short pages that are not the last one.
      const done = got === 0 || (typeof total === "number" ? seen >= total : got < size);
      const next: Option.Option<State> = done
        ? Option.none()
        : Option.some({ page: state.page + 1, seen, size });
      return [[page], next] as const;
    }),
  );
};
