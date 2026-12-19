import { isDeepStrictEqual } from "node:util";
import { checkCitations, parseRefusalThreshold } from "../agent/index.js";
import { evalReportSchema } from "./schema.js";

export function replayCitations(input: unknown, override?: string) {
  const parsed = evalReportSchema.safeParse(input);
  if (
    !parsed.success ||
    parsed.data.run.mode !== "full" ||
    !parsed.data.results.length
  ) {
    throw new Error(
      "citation replay requires a non-empty, unsanitized full v3 report",
    );
  }
  const { run, results } = parsed.data;
  const recordedThreshold = parseRefusalThreshold(run.agentRefusalThreshold);
  const threshold =
    override === undefined
      ? recordedThreshold
      : parseRefusalThreshold(override);
  const questions = results.map(({ id, expectRefusal, agent }) => {
    if (!agent?.verification) {
      throw new Error(
        `${id}: missing verification data; older reports cannot be replayed`,
      );
    }
    const { searches, verification } = agent;
    const recorded = checkCitations(
      searches,
      verification,
      recordedThreshold,
      "cited-hit",
    );
    if (
      agent.refused !== (recorded.reason !== "answered") ||
      !isDeepStrictEqual(agent.citationChunkIds, recorded.citationChunkIds)
    ) {
      throw new Error(
        `${id}: replay does not match the recorded refusal or citations`,
      );
    }

    const previous = checkCitations(
      searches,
      verification,
      threshold,
      "any-hit",
    );
    const current =
      threshold === recordedThreshold
        ? recorded
        : checkCitations(searches, verification, threshold, "cited-hit");
    return {
      id,
      expectRefusal,
      recorded: recorded.reason,
      previous: previous.reason,
      current: current.reason,
      ruleChanged: !isDeepStrictEqual(previous, current),
      thresholdChanged: !isDeepStrictEqual(recorded, current),
    };
  });

  function summarize(rule: "previous" | "current") {
    return {
      falseAnswers: questions.filter(
        (q) => q.expectRefusal && q[rule] === "answered",
      ).length,
      falseRefusals: questions.filter(
        (q) => !q.expectRefusal && q[rule] !== "answered",
      ).length,
    };
  }

  return {
    recordedThreshold,
    threshold,
    previous: summarize("previous"),
    current: summarize("current"),
    questions,
  };
}
