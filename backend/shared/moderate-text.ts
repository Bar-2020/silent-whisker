import { ApplyGuardrailCommand, BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { TEXT_CHECK_COST_MICRO_USD } from '../../shared/constants/cost';
import { STATUS_UNPROCESSABLE } from '../../shared/constants/http';
import { TEXT_CHECK_TIMEOUT_MS } from '../../shared/constants/profile';
import { Refusal, refuse } from './api';
import { meteredCall } from './metered-call';
import type { CostGuard } from './metered-call.types';
import type { GuardrailSettings } from './schemas/settings.schema';

/** The check could not run: the breaker has tripped (R-05) or the call failed (R-04). */
export class CheckUnavailable extends Error {}

/** The guardrail blocked the text: the answer is `MODERATION_REJECTED` (422). */
export class ModerationRejected extends Refusal {
  constructor() {
    super(refuse(STATUS_UNPROCESSABLE, 'MODERATION_REJECTED'));
  }
}

const bedrock = new BedrockRuntimeClient({});

/** One call of the text moderation guardrail; its answer is `NONE` or `GUARDRAIL_INTERVENED`. */
const applyGuardrail = async (
  guardrail: GuardrailSettings,
  text: string
): Promise<string | undefined> => {
  const answer = await bedrock.send(
    new ApplyGuardrailCommand({
      guardrailIdentifier: guardrail.GUARDRAIL_ID,
      guardrailVersion: guardrail.GUARDRAIL_VERSION,
      source: 'INPUT',
      content: [{ text: { text } }],
    }),
    { abortSignal: AbortSignal.timeout(TEXT_CHECK_TIMEOUT_MS) }
  );
  return answer.action;
};

/** Passes when the guardrail lets the text through; every other outcome stops the save. */
export async function moderateText(
  guard: CostGuard,
  guardrail: GuardrailSettings,
  text: string
): Promise<void> {
  let action: string | undefined;
  try {
    const outcome = await meteredCall(guard, TEXT_CHECK_COST_MICRO_USD, () =>
      applyGuardrail(guardrail, text)
    );
    if (outcome.outcome === 'deferred') throw new CheckUnavailable();
    action = outcome.value;
  } catch (error) {
    if (!(error instanceof CheckUnavailable)) console.error('text moderation failed', error);
    throw new CheckUnavailable('The text check could not run', { cause: error });
  }
  if (action === 'GUARDRAIL_INTERVENED') throw new ModerationRejected();
  if (action !== 'NONE') throw new CheckUnavailable(`Unknown guardrail answer ${String(action)}`);
}

/** How a text check ended, for content that waits when it cannot be checked (R-05, D-120). */
export type TextVerdict = 'passed' | 'rejected' | 'unavailable';

/** `moderateText` as a verdict: a rejection and a check that could not run are answers, not errors. */
export async function checkText(
  guard: CostGuard,
  guardrail: GuardrailSettings,
  text: string
): Promise<TextVerdict> {
  try {
    await moderateText(guard, guardrail, text);
    return 'passed';
  } catch (error) {
    if (error instanceof ModerationRejected) return 'rejected';
    if (error instanceof CheckUnavailable) return 'unavailable';
    throw error;
  }
}
