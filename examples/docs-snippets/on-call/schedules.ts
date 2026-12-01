// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    // #region schedule
    const schedule = yield* BetterStack.Incidents.OnCallSchedule("primary", {
      name: "Primary on-call",
    });
    // #endregion schedule

    // #region rotation
    yield* BetterStack.Incidents.OnCallRotation("primary-rotation", {
      scheduleId: schedule.id,
      users: ["alice@example.com", "bob@example.com"],
      rotationLength: 1,
      rotationInterval: "week",
      startRotationsAt: "2030-01-07T09:00:00Z",
    });
    // #endregion rotation

    // #region business-hours
    const support = yield* BetterStack.Incidents.OnCallSchedule("support", { name: "Support" });
    yield* BetterStack.Incidents.OnCallRotation("support-rotation", {
      scheduleId: support.id,
      users: ["carol@example.com", "dave@example.com"],
      rotationLength: 1,
      rotationInterval: "day",
      startRotationsAt: "2030-01-07T09:00:00Z",
      timezone: "Europe/Prague",
      workingHours: [
        { day: "monday", startTime: "09:00", endTime: "17:00" },
        { day: "tuesday", startTime: "09:00", endTime: "17:00" },
        { day: "wednesday", startTime: "09:00", endTime: "17:00" },
        { day: "thursday", startTime: "09:00", endTime: "17:00" },
        { day: "friday", startTime: "09:00", endTime: "17:00" },
      ],
    });
    // #endregion business-hours

    // #region page
    yield* BetterStack.Incidents.EscalationPolicy("primary-policy", {
      name: "Primary on-call",
      steps: [
        {
          type: "escalation",
          waitBefore: 0,
          stepMembers: [{ type: "current_on_call", id: schedule.id }],
        },
      ],
    });
    // #endregion page

    return { scheduleId: schedule.id };
  }),
);
