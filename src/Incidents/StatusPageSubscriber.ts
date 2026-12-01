import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { crud } from "../internal/crud.ts";
import { listWithParent, mapItems, mapOutput, withParent, wrapOp } from "../internal/ops.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Incidents from "../sdk/services/incidents.ts";

/** Props of {@link StatusPageSubscriber}. */
export interface StatusPageSubscriberProps
  extends Omit<Incidents.CreateStatusPageSubscriberRequest, "teamId">, TeamProp {}

/** Attributes of {@link StatusPageSubscriber}: the subscriber as the API returns it. */
export interface StatusPageSubscriberAttributes extends Omit<
  Incidents.StatusPageSubscriber,
  "statusPageId" | "statusPageResourceIds"
> {
  /** The status page the subscriber follows. */
  statusPageId: string;
  /**
   * The status page resources the subscriber follows (as strings, like the
   * props); empty when it follows the whole page.
   */
  statusPageResourceIds?: Array<string> | undefined;
}

/**
 * Props for {@link StatusPageSubscriber.lookup}: a subscriber is addressed
 * through its page, by id or by e-mail (matched ignoring case).
 */
export type StatusPageSubscriberLookup =
  | {
      /** The status page's id. */
      statusPageId: string;
      /** The subscriber's id. */
      id: string;
      /** Team whose token selects the page, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    }
  | {
      /** The status page's id. */
      statusPageId: string;
      /** The subscriber's e-mail address, matched ignoring case. */
      email: string;
      /** Team whose token selects the page, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    };

export type StatusPageSubscriber = Resource<
  "BetterStack.Incidents.StatusPageSubscriber",
  StatusPageSubscriberProps,
  StatusPageSubscriberAttributes,
  never,
  Providers,
  StatusPageSubscriberLookup
>;

/**
 * An e-mail address subscribed to a Better Stack {@link StatusPage}'s
 * updates: for the whole page, or only for some of its
 * {@link StatusPageResource}s (`statusPageResourceIds`). **Better Stack
 * sends this address e-mail** whenever the page posts a status report or
 * update, so subscribe only addresses that expect it. A subscriber created
 * through the API is confirmed at once (no confirmation e-mail round trip).
 *
 * `statusPageResourceIds` changes in place; removing it from the config
 * follows the whole page again. `email` can't be changed and `statusPageId`
 * (the parent) and `teamId` replace the subscriber; an e-mail change that
 * only differs in case is the same address, so the old subscription is
 * removed before the new one is made.
 *
 * Deleting it unsubscribes the address ("The subscriber stops getting updates
 * and is marked as unsubscribed"); subscribing the same address again brings
 * the old subscriber back with its ID. An existing subscription of the same
 * address on the page is adopted with `--adopt`.
 *
 * @see https://betterstack.com/docs/uptime/api/status-page-subscribers/
 *
 * ### Subscribing an address
 * **Example:** The on-call mailbox follows the API only
 * ```typescript
 * const page = yield* BetterStack.Incidents.StatusPage("status", {
 *   companyName: "Acme Cloud",
 *   timezone: "UTC",
 * });
 * const api = yield* BetterStack.Incidents.StatusPageResource("api-item", {
 *   statusPageId: page.id,
 *   resourceType: "Monitor",
 *   resourceId: monitor.id,
 *   publicName: "Public API",
 * });
 * yield* BetterStack.Incidents.StatusPageSubscriber("oncall", {
 *   statusPageId: page.id,
 *   email: "oncall@acme.example.com",
 *   statusPageResourceIds: [api.id],
 * });
 * ```
 *
 * ### Looking up a subscriber
 * **Example:** By e-mail on a page
 * ```typescript
 * const existing = BetterStack.Incidents.StatusPageSubscriber.lookup({
 *   statusPageId: "123",
 *   email: "oncall@acme.example.com",
 * });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const StatusPageSubscriber = Resource<StatusPageSubscriber>(
  "BetterStack.Incidents.StatusPageSubscriber",
);

/** The API answers the resource ids as numbers; the props take strings. */
const normalize = <S extends Incidents.StatusPageSubscriber>(subscriber: S) => ({
  ...subscriber,
  statusPageResourceIds: subscriber.statusPageResourceIds?.map(String),
});

const sameAddress = (a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();

export const StatusPageSubscriberProvider = () =>
  crud(StatusPageSubscriber, {
    // The responses carry the page id as a number: stamp it from the request.
    ops: {
      create: withParent(mapOutput(Incidents.createStatusPageSubscriber, normalize), [
        "statusPageId",
      ]),
      read: withParent(mapOutput(Incidents.getStatusPageSubscriber, normalize), ["statusPageId"]),
      // `statusPageResourceIds` is required on update and replaces the selection: a
      // selection removed from the config (sent as `null`) follows the whole page (`[]`).
      update: wrapOp(Incidents.updateStatusPageSubscriber, (input) =>
        Incidents.updateStatusPageSubscriber({
          ...input,
          statusPageResourceIds: input.statusPageResourceIds ?? [],
        }),
      ),
      delete: Incidents.deleteStatusPageSubscriber,
      list: listWithParent(mapItems(Incidents.listStatusPageSubscriber, normalize), [
        "statusPageId",
      ]),
    },
    key: (subscriber) => ({ statusPageId: subscriber.statusPageId, id: subscriber.id }),
    nullOnRemove: ["statusPageResourceIds"],
    // Same page, same address in another case: the new subscription would be the old one.
    deleteFirst: (news, olds) =>
      news.statusPageId === olds.statusPageId && sameAddress(news.email, olds.email),
    // Enumerate every status page's subscribers.
    list: {
      parents: Stream.runCollect(Incidents.listStatusPage.items({})).pipe(
        Effect.map((pages) => pages.map((page) => ({ statusPageId: page.id }))),
      ),
    },
    // The e-mail is unique on a page (matched ignoring case, as the API does).
    lookup: {
      match: (lookup, item) => "email" in lookup && sameAddress(lookup.email, item.email),
    },
    adoptBy: { match: (props) => (item) => sameAddress(props.email, item.email) },
    stables: ["id", "statusPageId", "email", "createdAt"],
  });
