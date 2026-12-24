import { asString, isRecord } from './readers.js';

/** The answer to a permission request that cannot be approved. */
export const DECLINED_PERMISSION = { outcome: { outcome: 'cancelled' } } as const;

/**
 * Every agent runs without permission prompts, so a request that still arrives is approved, once when the agent offers that.
 * Undefined when there is nothing to approve: the agent offers no allow option, or it asks to leave plan mode (`switch_mode`),
 * where a yes would tell it that a person had read and approved its plan.
 */
export function approvedPermission(params: unknown): { outcome: { outcome: 'selected'; optionId: string } } | undefined {
  if (!isRecord(params) || !Array.isArray(params.options)) return undefined;
  if (isRecord(params.toolCall) && params.toolCall.kind === 'switch_mode') return undefined;
  const options = params.options.filter(isRecord);
  const allow = options.find((option) => option.kind === 'allow_once') ?? options.find((option) => option.kind === 'allow_always');
  const optionId = asString(allow?.optionId);
  return optionId ? { outcome: { outcome: 'selected', optionId } } : undefined;
}
