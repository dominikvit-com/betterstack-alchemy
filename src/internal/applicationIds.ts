/**
 * Errors integrations take `applications[].application_id` as a string in a
 * request but answer it as an integer. Responses are normalized to the
 * request's shape (strings) so a redeploy compares like with like and the
 * attributes hold the same type the props (and `Errors.Application.id`) use.
 */

/** An `{ applicationId, environments }` entry as a response holds it. */
interface ApplicationEntry {
  readonly applicationId?: number | string | undefined;
  readonly environments?: ReadonlyArray<string> | undefined;
}

/** `[{ applicationId: 123 }]` → `[{ applicationId: "123" }]`. */
export const stringifyApplicationIds = <E extends ApplicationEntry>(
  entries: ReadonlyArray<E> | undefined,
): Array<Omit<E, "applicationId"> & { applicationId?: string }> | undefined =>
  entries?.map(({ applicationId, ...rest }) => ({
    ...rest,
    ...(applicationId === undefined ? {} : { applicationId: String(applicationId) }),
  }));
