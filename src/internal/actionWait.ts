/**
 * A `failWhen` for the wait that follows an action (attach, resize, rescale,
 * move): right after the call the API may still answer the state it had
 * before the action for a read or two — a state that, once the action has
 * started, would mean it failed (`available` after an attach, `running`
 * with the old type after a rescale). Failure states count only once an
 * in-progress state has been seen, or after `graceReads` reads.
 *
 * Make a fresh one per wait (it counts reads).
 */
export const afterAction = <A>(
  failWhen: (state: A) => boolean,
  inProgress: (state: A) => boolean,
  graceReads = 2,
): ((state: A) => boolean) => {
  let reads = 0;
  let started = false;
  return (state) => {
    reads += 1;
    if (inProgress(state)) started = true;
    return (started || reads > graceReads) && failWhen(state);
  };
};
