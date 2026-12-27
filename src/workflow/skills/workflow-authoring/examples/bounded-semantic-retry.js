export const meta = {
  name: "bounded_semantic_retry",
  description: "Separate runtime retries from bounded attempts to satisfy an acceptance criterion",
  phases: [{ title: "Attempt" }],
};

// ADAPT: define task-owned acceptance, prompts, bounds, and structured result fields.
const maxSemanticAttempts =
  args && Number.isInteger(args.maxSemanticAttempts) ? Math.max(1, Math.min(args.maxSemanticAttempts, 5)) : 3;
const transportRetries =
  args && Number.isInteger(args.transportRetries) ? Math.max(0, Math.min(args.transportRetries, 3)) : 0;
const resultSchema = {
  type: "object",
  properties: {
    accepted: { type: "boolean" },
    answer: { type: "string" },
    feedback: { type: "string" },
  },
  required: ["accepted", "answer", "feedback"],
};
const attempts = [];
let feedback = "";
let acceptedResult = null;

await phase("Attempt");
for (let attempt = 1; attempt <= maxSemanticAttempts; attempt++) {
  const result = await agent(
    `Produce an acceptable answer.${feedback ? ` Address this prior feedback: ${feedback}` : ""}`,
    {
      label: `semantic-attempt:${attempt}`,
      schema: resultSchema,
      // Runtime retries repeat the call. Exhaustion throws rather than advancing the semantic loop.
      retries: transportRetries,
    },
  );
  const status = result.accepted ? "accepted" : "rejected";
  attempts.push({ attempt, status, result });
  if (result.accepted) {
    acceptedResult = result;
    break;
  }
  feedback = result.feedback;
}

// INVARIANT: semantic exhaustion is returned visibly; it is not presented as success or thrown away.
return {
  ok: acceptedResult !== null,
  exhausted: acceptedResult === null && attempts.length === maxSemanticAttempts,
  result: acceptedResult,
  attempts,
};
