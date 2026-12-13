/**
 * What the text guardrail answers, and the questions put to it. It does not touch the Bedrock client: the lint rule that
 * sends every paid AWS call through `meteredCall` reads a helper as code and only a `*.test.ts` file as a test. So each
 * test file wires its own `mockClient(BedrockRuntimeClient).on(ApplyGuardrailCommand).callsFake(guardrailAnswer)` once,
 * as `backend/update-profile/handler.test.ts` makes its mock, and `startWorld` puts this fake back to "passes".
 */

export type GuardrailBehaviour = (
  input: unknown
) => Promise<{ action: 'NONE' | 'GUARDRAIL_INTERVENED' }>;

const passes: GuardrailBehaviour = () => Promise.resolve({ action: 'NONE' });

let behaviour: GuardrailBehaviour = passes;
let questions: unknown[] = [];

/** What the test file's mock calls: it keeps the question, then answers as the test said. */
export const guardrailAnswer: GuardrailBehaviour = (input) => {
  questions.push(input);
  return behaviour(input);
};

/** Forgets the questions and lets everything through; `startWorld` calls it. */
export const resetGuardrail = (): void => {
  behaviour = passes;
  questions = [];
};

/** The requests the guardrail was sent, in order. */
export const guardrailChecks = (): unknown[] => [...questions];

/** The guardrail answers as `next` says. */
export const guardrailAnswers = (next: GuardrailBehaviour): void => {
  behaviour = next;
};

export const guardrailPasses = (): void => {
  guardrailAnswers(passes);
};
export const guardrailRejects = (): void => {
  guardrailAnswers(() => Promise.resolve({ action: 'GUARDRAIL_INTERVENED' }));
};
export const guardrailThrows = (): void => {
  guardrailAnswers(() => Promise.reject(new Error('Bedrock is down')));
};
/** An answer the check never gives (PROF-07 reads it as a check that failed). */
export const guardrailNonsense = (): void => {
  guardrailAnswers(() => Promise.resolve({ action: 'MAYBE' as unknown as 'NONE' }));
};
/** The guardrail answers after `ms` of the faked clock (needs `setTimeout` in the faked timers). */
export const guardrailAnswersAfter = (
  ms: number,
  action: 'NONE' | 'GUARDRAIL_INTERVENED'
): void => {
  guardrailAnswers(
    () =>
      new Promise((resolve) => {
        setTimeout(() => {
          resolve({ action });
        }, ms);
      })
  );
};
