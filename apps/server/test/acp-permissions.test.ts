import { describe, expect, it } from 'vitest';
import { approvedPermission } from '../src/providers/transport/acp/index.js';

const once = { optionId: 'yes', name: 'Allow', kind: 'allow_once' };
const always = { optionId: 'always', name: 'Always allow', kind: 'allow_always' };
const reject = { optionId: 'no', name: 'Reject', kind: 'reject_once' };

describe('approvedPermission', () => {
  it('approves one time when the agent offers it, and otherwise takes the only allow option there is', () => {
    expect(approvedPermission({ options: [always, reject, once] })).toEqual({ outcome: { outcome: 'selected', optionId: 'yes' } });
    expect(approvedPermission({ options: [reject, always] })).toEqual({ outcome: { outcome: 'selected', optionId: 'always' } });
  });

  it('approves nothing when there is no allow option or the request is malformed', () => {
    for (const params of [undefined, {}, { options: [] }, { options: [reject] }, { options: [{ kind: 'allow_once' }] }]) {
      expect(approvedPermission(params)).toBeUndefined();
    }
  });

  it('never approves a plan for the person', () => {
    expect(approvedPermission({ toolCall: { kind: 'switch_mode' }, options: [once] })).toBeUndefined();
  });
});
