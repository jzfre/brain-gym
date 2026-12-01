import { describe, expect, it } from "vitest";
import { shuffleLsatQuestion } from "@/lib/exercises/lsat-logical-reasoning/shuffle";
import type { LsatGeneratedQuestion } from "@/lib/exercises/lsat-logical-reasoning/schemas";

const question: LsatGeneratedQuestion = {
  number: 1,
  stimulus:
    "The city replaced its bus fleet and ridership rose the following quarter, so officials concluded the new buses caused the increase.",
  questionStem: "Which one of the following is an assumption required by the argument?",
  choices: { A: "alpha", B: "beta", C: "gamma", D: "delta", E: "epsilon" },
  questionType: "Necessary assumption",
  correctChoice: "A",
  explanation: "The argument depends on ruling out other causes of the ridership increase.",
  distractorAnalyses: {
    A: "correct analysis",
    B: "beta analysis",
    C: "gamma analysis",
    D: "delta analysis",
    E: "epsilon analysis"
  }
};

describe("shuffleLsatQuestion", () => {
  it("uses Fisher-Yates to move answer text and remap the correct letter", () => {
    // Four zeroes move the original A from the first position to the last.
    const shuffled = shuffleLsatQuestion(question, () => 0);

    expect(shuffled.choices).toEqual({
      A: "beta",
      B: "gamma",
      C: "delta",
      D: "epsilon",
      E: "alpha"
    });
    expect(shuffled.correctChoice).toBe("E");
  });

  it("keeps distractor analyses aligned with their shuffled answer text", () => {
    const shuffled = shuffleLsatQuestion(question, () => 0);

    expect(shuffled.distractorAnalyses).toEqual({
      A: "beta analysis",
      B: "gamma analysis",
      C: "delta analysis",
      D: "epsilon analysis",
      E: "correct analysis"
    });
  });

  it("does not mutate the validated model output", () => {
    const original = structuredClone(question);
    shuffleLsatQuestion(question, () => 0.5);

    expect(question).toEqual(original);
  });
});

describe("label references preserve question meaning", () => {
  it.each(["explanation", "stimulus", "questionStem"] as const)("does not shuffle when %s references a letter", (field) => {
    const source = { ...question, [field]: "Option A is correct, whereas C is not." };
    expect(shuffleLsatQuestion(source, () => 0)).toEqual(source);
  });

  it("keeps self-referential options and free-text analysis aligned", () => {
    const source = { ...question, choices: { ...question.choices, D: "Neither A nor B" } };
    expect(shuffleLsatQuestion(source, () => 0)).toEqual(source);
    const withAnalysis = { ...question, distractorAnalyses: { ...question.distractorAnalyses, B: "Unlike A, this requires too much." } };
    expect(shuffleLsatQuestion(withAnalysis, () => 0)).toEqual(withAnalysis);
  });
});


it.each(["choice b is correct", "The first option is correct", "Option two is correct", "All of the above", "Both preceding choices", "The previous answer is wrong"])("preserves order for potentially positional wording: %s", (explanation) => {
  const source = { ...question, explanation };
  expect(shuffleLsatQuestion(source, () => 0)).toEqual(source);
});

describe("ordinary prose does not disable shuffling", () => {
  it.each([
    "A city replaced its bus fleet, and a year later ridership rose by a third.",
    "Critics, e.g. a transit union, argue that a fare cut explains the change; i.e. price did.",
    "The answer a commuter gives depends on the options a city offers and the choice a rider makes."
  ])("still shuffles: %s", (stimulus) => {
    const shuffled = shuffleLsatQuestion({ ...question, stimulus }, () => 0);
    expect(shuffled.correctChoice).toBe("E");
    expect(shuffled.choices.E).toBe("alpha");
  });

  it.each([
    "(A) is the only option that addresses the gap.",
    "A is correct because it rules out the alternative cause.",
    "Unlike A, this restates the conclusion.",
    "The credited response is A.",
    "Answer A works; option (b) does not.",
    "Choices C and D both strengthen the argument."
  ])("preserves order when a label is referenced: %s", (explanation) => {
    const source = { ...question, explanation };
    expect(shuffleLsatQuestion(source, () => 0)).toEqual(source);
  });
});
