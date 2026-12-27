import type { Refinement, Run } from "./runs.ts";

export function refinementPrompt(run: Run): string {
  const { mode, source, rounds } = run.refinement!;
  return `Help the person refine this ticket before implementation planning. Inspect the repo to resolve relevant facts yourself.
Mode: ${mode ?? "interview"}.
In interview mode, ask up to three questions about decisions that materially affect requirements, scope, or acceptance criteria.
Ask only questions the person can answer now, and give a concrete suggested answer for each. Use the answered rounds as decisions.
Do not repeat settled questions. Return no questions when the ticket is clear enough to plan.
In direct mode, return a draft immediately with an empty questions array. Record material unknowns as open questions in the draft.
Use the same Markdown ticket layout in both modes: Summary, Scope, Acceptance criteria, and, if needed, Open questions.
Explicitly mark open decisions. Do not treat unaccepted suggestions as requirements or include an implementation plan.
Return only a JSON object with "draft" (a Markdown string) and "questions" (an array of objects with "question" and "suggestion" strings).

${JSON.stringify({ title: run.title, ticket: source ?? run.ticket, rounds })}`;
}

export function readRefinement(text: string, mode?: Refinement["mode"]): Pick<Refinement, "draft" | "questions"> {
  try {
    const { draft, questions } = JSON.parse(text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1"));
    if (typeof draft === "string" && draft.trim() && Array.isArray(questions) && questions.length <= 3 &&
        questions.every((item) => typeof item?.question === "string" && item.question.trim() &&
          typeof item.suggestion === "string" && item.suggestion.trim())) {
      return { draft, questions: mode === "direct" ? [] : questions.map(({ question, suggestion }) => ({ question, suggestion })) };
    }
  } catch {
    // The agent can return malformed JSON. Keep the previous draft and allow a retry.
  }
  throw new Error("The agent did not return a usable refinement round. Try again.");
}
