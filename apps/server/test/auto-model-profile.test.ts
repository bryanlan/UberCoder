import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { ModelProfileService, type WoRunner } from '../src/model-profiles/service.js';
import { SendRejectedError } from '../src/providers/transport/types.js';
import { provider } from './helpers/session-fixtures.js';
import { eventLogLines, structuredSessionFixture, type StructuredSessionFixture } from './helpers/structured-session-fixture.js';

const level = (model: string, label: string, effort: string) => ({ model, label, effort, launch_name: model });
const PROFILES = JSON.stringify({ profiles: {
  codex: { provider: 'openai', levels: {
    ultra: level('gpt-6-astra', 'GPT-6 Astra', 'xhigh'), high: level('gpt-6.1-sol', 'GPT-6.1 Sol', 'xhigh'),
    medium: level('gpt-6.1-terra', 'GPT-6.1 Terra', 'high'), low: level('gpt-6-luna', 'GPT-6 Luna', 'xhigh'),
  } },
  claude: { provider: 'anthropic', levels: {
    ultra: level('claude-fable-5-1', 'Claude Fable 5.1', 'xhigh'), high: level('claude-opus-5-5', 'Claude Opus 5.5', 'xhigh'),
    medium: level('claude-sonnet-5-5', 'Claude Sonnet 5.5', 'high'), low: level('claude-haiku-5-5', 'Claude Haiku 5.5', 'high'),
  } },
  grok: { provider: 'xai', levels: { medium: level('grok-4.7', 'Grok 4.7', 'high'), low: level('grok-4.7', 'Grok 4.7', 'high') } },
} });
const routed = (model: string, label: string, effort: string, extra: Record<string, unknown> = {}) => JSON.stringify({
  status: 'route', role: 'implementer', model, label, effort, launch_name: model, quota_state: 'on_pace',
  reason: `Best implementer fit is ${label} at ${effort} effort.`,
  classifier: { status: 'ok', role_choice: 'implementer', role_probabilities: { implementer: 0.91 }, difficulty_choice: 'lighter' }, ...extra,
});

/** A `wo` stand-in the test steers: the router's next answers, and every route call it received. */
function stubWo() {
  const routeCalls: string[][] = [];
  const answers: Array<string | Error> = [];
  const run: WoRunner = async (_wo, args) => {
    if (args[0] === 'profiles') return { stdout: PROFILES, stderr: '' };
    routeCalls.push(args);
    const next = answers.shift() ?? new Error('no route answer queued');
    if (next instanceof Error) throw next;
    return { stdout: next, stderr: '' };
  };
  return { service: new ModelProfileService({}, run), routeCalls, answers };
}

const open: StructuredSessionFixture[] = [];
function autoFixture() {
  const wo = stubWo();
  const f = structuredSessionFixture({ manager: { modelProfiles: wo.service } });
  open.push(f);
  return { f, ...wo };
}
afterEach(async () => { for (const f of open.splice(0)) await f.cleanup(); });
const finishTurn = async (f: StructuredSessionFixture, id: string) => {
  f.plugin.instance!.sessions[0]!.completeTurn();
  await expect.poll(() => f.row(id).isWorking).toBe(false);
};
const sentTurns = (f: StructuredSessionFixture, ref: string) => f.calls(ref, 'sendTurn').map(call => call.args[0] as { text: string; model?: string; effort?: string });

describe('Auto model profile on a structured session', () => {
  it('starts a session on Auto with the next message waiting to be routed, and no model chosen yet', async () => {
    const { f, routeCalls } = autoFixture();
    const { session } = await f.bindNew({ codexProfile: 'auto' });
    expect(f.row(session.id)).toMatchObject({ codexProfile: 'auto', autoRoute: { routePending: true } });
    expect(f.row(session.id).autoRoute?.decision).toBeUndefined();
    expect(f.plugin.instance!.sessions[0]!.options.model).toBeUndefined();
    expect(routeCalls).toHaveLength(0);
  });

  it('routes the first message once, applies the model and effort before the turn, and records the decision', async () => {
    const { f, routeCalls, answers } = autoFixture();
    const { session } = await f.bindNew({ codexProfile: 'auto' });
    answers.push(routed('gpt-6.1-terra', 'GPT-6.1 Terra', 'low'));

    await f.manager.sendInput(session.id, 'add a --json flag to the export command');
    expect(routeCalls).toHaveLength(1);
    expect(routeCalls[0]).toEqual(['route', '--task', 'add a --json flag to the export command', '--latest-message', 'add a --json flag to the export command', '--launcher', 'console', '--provider', 'openai', '--json']);
    expect(sentTurns(f, session.conversationRef)).toEqual([expect.objectContaining({ text: 'add a --json flag to the export command', model: 'gpt-6.1-terra', effort: 'low' })]);
    expect(f.row(session.id)).toMatchObject({
      codexProfile: 'auto', modelProfileRequest: undefined,
      // The second message will be checked again, so the row asks for it and remembers what this routing saw.
      autoRoute: { routePending: true, routedPrompts: 1, previousPrompt: 'add a --json flag to the export command', decision: {
        source: 'router', model: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', effort: 'low', launchName: 'gpt-6.1-terra',
        role: 'implementer', rolePercent: 91, difficulty: 'lighter', quotaState: 'on_pace', reason: 'Best implementer fit is GPT-6.1 Terra at low effort.',
      } },
    });
    expect((await f.manager.getSessionScreen(session.id))!.screen.model).toBe('gpt-6.1-terra low');
  });

  it('checks the second message once more with the conversation so far, keeps the model when the answer is the same, and then holds the choice', async () => {
    const { f, routeCalls, answers } = autoFixture();
    const { session } = await f.bindNew({ codexProfile: 'auto' });
    answers.push(routed('gpt-6.1-terra', 'GPT-6.1 Terra', 'low'));
    await f.manager.sendInput(session.id, 'first');
    f.plugin.instance!.sessions[0]!.completeTurn();
    await expect.poll(() => f.row(session.id).isWorking).toBe(false);

    answers.push(routed('gpt-6.1-terra', 'GPT-6.1 Terra', 'low'));
    await f.manager.sendInput(session.id, 'second');
    expect(routeCalls).toHaveLength(2);
    expect(routeCalls[1]).toEqual(['route', '--task', 'second\n\nfirst', '--latest-message', 'second', '--launcher', 'console', '--provider', 'openai', '--json']);
    // A clear second answer is final, and the same model keeps running without a second status line.
    expect(f.row(session.id).autoRoute).toEqual({ routePending: false, decision: expect.objectContaining({ launchName: 'gpt-6.1-terra' }) });
    f.plugin.instance!.sessions[0]!.completeTurn();
    await expect.poll(() => f.row(session.id).isWorking).toBe(false);
    await f.manager.sendInput(session.id, 'third');
    expect(routeCalls).toHaveLength(2);
    expect(sentTurns(f, session.conversationRef).map(turn => turn.model)).toEqual(['gpt-6.1-terra', 'gpt-6.1-terra', 'gpt-6.1-terra']);
  });

  it('lets the second-message check switch the model, applying it before that turn, and a clear answer is final', async () => {
    const { f, routeCalls, answers } = autoFixture();
    const { session } = await f.bindNew({ codexProfile: 'auto' });
    answers.push(routed('gpt-6-luna', 'GPT-6 Luna', 'low'));
    await f.manager.sendInput(session.id, 'hi, can you help with the exporter');
    f.plugin.instance!.sessions[0]!.completeTurn();
    await expect.poll(() => f.row(session.id).isWorking).toBe(false);

    answers.push(routed('gpt-6.1-sol', 'GPT-6.1 Sol', 'high'));
    await f.manager.sendInput(session.id, 'it must stream rows without loading the whole table');
    expect(routeCalls).toHaveLength(2);
    expect(sentTurns(f, session.conversationRef).at(-1)).toMatchObject({ text: 'it must stream rows without loading the whole table', model: 'gpt-6.1-sol', effort: 'high' });
    expect(f.row(session.id)).toMatchObject({ modelProfileRequest: undefined, autoRoute: { routePending: false, decision: { launchName: 'gpt-6.1-sol', effort: 'high' } } });
    expect(f.row(session.id).autoRoute?.routedPrompts).toBeUndefined();
    f.plugin.instance!.sessions[0]!.completeTurn();
    await expect.poll(() => f.row(session.id).isWorking).toBe(false);
    await f.manager.sendInput(session.id, 'third');
    expect(routeCalls).toHaveLength(2);
    expect(sentTurns(f, session.conversationRef).at(-1)).toMatchObject({ model: 'gpt-6.1-sol', effort: 'high' });
  });

  it('routes again on the next message after A is pressed again, keeping the old model until then', async () => {
    const { f, routeCalls, answers } = autoFixture();
    const { session } = await f.bindNew({ codexProfile: 'auto' });
    answers.push(routed('gpt-6.1-terra', 'GPT-6.1 Terra', 'low'));
    await f.manager.sendInput(session.id, 'first');
    f.plugin.instance!.sessions[0]!.completeTurn();
    await expect.poll(() => f.row(session.id).isWorking).toBe(false);

    const pressed = await f.manager.requestModelProfile(session.id, 'auto');
    expect(pressed.session).toMatchObject({ codexProfile: 'auto', autoRoute: { routePending: true, decision: { model: 'gpt-6.1-terra' } }, modelProfileRequest: undefined });
    expect(routeCalls).toHaveLength(1);

    answers.push(routed('gpt-6.1-sol', 'GPT-6.1 Sol', 'high'));
    await f.manager.sendInput(session.id, 'a much harder second task');
    expect(routeCalls).toHaveLength(2);
    // Pressing A reset everything: this prompt is routed on its own, as the first, and the one after it is checked again.
    expect(routeCalls[1]![2]).toBe('a much harder second task');
    expect(sentTurns(f, session.conversationRef).at(-1)).toMatchObject({ model: 'gpt-6.1-sol', effort: 'high' });
    expect(f.row(session.id).autoRoute).toMatchObject({ routePending: true, routedPrompts: 1, previousPrompt: 'a much harder second task', decision: { model: 'gpt-6.1-sol' } });
  });

  it('applies Medium and records a visible warning when the router fails, without holding the message back', async () => {
    const { f, routeCalls, answers } = autoFixture();
    const { session } = await f.bindNew({ codexProfile: 'auto' });
    answers.push(Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM' }));

    await f.manager.sendInput(session.id, 'do the thing');
    expect(sentTurns(f, session.conversationRef)).toEqual([expect.objectContaining({ text: 'do the thing', model: 'gpt-6.1-terra', effort: 'high' })]);
    expect(f.row(session.id)).toMatchObject({ codexProfile: 'auto', autoRoute: { routePending: true, routedPrompts: 1, decision: {
      source: 'fallback', model: 'gpt-6.1-terra', effort: 'high', warning: 'Auto unavailable: timed out after 8 s. Using Medium.',
    } } });
    // The failed routing counts as the first prompt, so the second is checked again; a router that is still down changes nothing,
    // and the choice is then final.
    expect(f.row(session.id).autoRoute).toMatchObject({ routePending: true, routedPrompts: 1 });
    f.plugin.instance!.sessions[0]!.completeTurn();
    await expect.poll(() => f.row(session.id).isWorking).toBe(false);
    await f.manager.sendInput(session.id, 'and again');
    expect(routeCalls).toHaveLength(2);
    expect(sentTurns(f, session.conversationRef).at(-1)).toMatchObject({ text: 'and again', model: 'gpt-6.1-terra', effort: 'high' });
    expect(f.row(session.id).autoRoute).toMatchObject({ routePending: false, decision: { source: 'fallback' } });
    f.plugin.instance!.sessions[0]!.completeTurn();
    await expect.poll(() => f.row(session.id).isWorking).toBe(false);
    await f.manager.sendInput(session.id, 'and once more');
    expect(routeCalls).toHaveLength(2);
  });

  it('switches from the Medium fallback when the router is back for the second message', async () => {
    const { f, answers } = autoFixture();
    const { session } = await f.bindNew({ codexProfile: 'auto' });
    answers.push(Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM' }));
    await f.manager.sendInput(session.id, 'one');
    f.plugin.instance!.sessions[0]!.completeTurn();
    await expect.poll(() => f.row(session.id).isWorking).toBe(false);
    answers.push(routed('gpt-6-luna', 'GPT-6 Luna', 'medium'));
    await f.manager.sendInput(session.id, 'two');
    expect(sentTurns(f, session.conversationRef).at(-1)).toMatchObject({ model: 'gpt-6-luna', effort: 'medium' });
    expect(f.row(session.id).autoRoute).toMatchObject({ routePending: false, decision: { source: 'router', launchName: 'gpt-6-luna' } });
  });

  it('applies Medium when the router answers without a model', async () => {
    const { f, answers } = autoFixture();
    const { session } = await f.bindNew({ codexProfile: 'auto' });
    answers.push(JSON.stringify({ status: 'defer', reason: 'Background work waits.' }));
    await f.manager.sendInput(session.id, 'x');
    expect(f.row(session.id).autoRoute?.decision).toMatchObject({ source: 'fallback', model: 'gpt-6.1-terra' });
    expect(f.row(session.id).autoRoute?.decision?.warning).toMatch(/^Auto unavailable: the router chose no model.* Using Medium\.$/);
  });

  it('routes the opening prompt of a session that starts on Auto, before its first turn', async () => {
    const { f, routeCalls, answers } = autoFixture();
    answers.push(routed('gpt-6-luna', 'GPT-6 Luna', 'medium'));
    const { session } = await f.bindNew({ codexProfile: 'auto', initialPrompt: 'summarize the readme' });
    expect(routeCalls).toHaveLength(1);
    expect(sentTurns(f, session.conversationRef)).toEqual([expect.objectContaining({ text: 'summarize the readme', model: 'gpt-6-luna', effort: 'medium' })]);
    expect(f.row(session.id).autoRoute).toMatchObject({ routePending: true, routedPrompts: 1, previousPrompt: 'summarize the readme' });
  });

  it('routes a queued message the same way, once', async () => {
    const { f, routeCalls, answers } = autoFixture();
    const { session } = await f.bindNew({ codexProfile: 'auto' });
    answers.push(routed('gpt-6.1-terra', 'GPT-6.1 Terra', 'low'));
    await f.manager.sendKeystrokes(session.id, { submissionId: randomUUID(), text: 'queued task', submittedText: 'queued task', keys: ['Enter'] });
    await expect.poll(() => sentTurns(f, session.conversationRef)).toHaveLength(1);
    expect(routeCalls).toHaveLength(1);
    expect(sentTurns(f, session.conversationRef)[0]).toMatchObject({ model: 'gpt-6.1-terra', effort: 'low' });
  });

  it('does not route a message that steers a running turn, and routes the next turn instead', async () => {
    const { f, routeCalls, answers } = autoFixture();
    const { session } = await f.bindNew({ codexProfile: 'auto' });
    answers.push(routed('gpt-6.1-terra', 'GPT-6.1 Terra', 'low'));
    await f.manager.sendInput(session.id, 'start a turn');
    await f.manager.requestModelProfile(session.id, 'auto'); // A again while the turn runs: the next turn is routed afresh
    expect(f.row(session.id).autoRoute).toMatchObject({ routePending: true });

    await f.manager.sendInput(session.id, 'and also this');
    expect(routeCalls).toHaveLength(1);
    expect(f.calls(session.conversationRef, 'steer')).toHaveLength(1);
    expect(f.row(session.id).autoRoute?.routePending).toBe(true);

    f.plugin.instance!.sessions[0]!.completeTurn();
    await expect.poll(() => f.row(session.id).isWorking).toBe(false);
    answers.push(routed('gpt-6.1-sol', 'GPT-6.1 Sol', 'high'));
    await f.manager.sendInput(session.id, 'next turn');
    expect(routeCalls).toHaveLength(2);
    expect(sentTurns(f, session.conversationRef).at(-1)).toMatchObject({ model: 'gpt-6.1-sol', effort: 'high' });
  });
});

describe('A level or thinking level the message asks for', () => {
  /** The router's answer when the latest message asked for a level (and maybe a thinking level): no role, and the request leads the reason. */
  const askedLevel = (model: string, label: string, effort: string, level: string, requestedEffort?: string) => JSON.stringify({
    status: 'route', role: null, level, level_source: 'classifier', requested_effort: requestedEffort ?? null,
    model, label, effort, launch_name: model, quota_state: 'on_pace', classifier: null,
    reason: `Your latest message asked for the ${level} level${requestedEffort ? ` and ${requestedEffort} thinking` : ''}. Best ${level}-level fit is ${label} at ${effort} effort.`,
  });

  it('follows a level the first message asks for, and does not check the second message again', async () => {
    const { f, routeCalls, answers } = autoFixture();
    const { session } = await f.bindNew({ codexProfile: 'auto' });
    answers.push(askedLevel('gpt-6.1-sol', 'GPT-6.1 Sol', 'xhigh', 'high'));
    await f.manager.sendInput(session.id, 'use high for this: tidy the exporter');

    expect(routeCalls[0]).toEqual(['route', '--task', 'use high for this: tidy the exporter', '--latest-message', 'use high for this: tidy the exporter',
      '--launcher', 'console', '--provider', 'openai', '--json']);
    expect(sentTurns(f, session.conversationRef)).toEqual([expect.objectContaining({ model: 'gpt-6.1-sol', effort: 'xhigh' })]);
    // What the person asked for is final: no second-message check.
    expect(f.row(session.id).autoRoute).toEqual({ routePending: false, decision: expect.objectContaining({ level: 'high', levelSource: 'classifier', launchName: 'gpt-6.1-sol' }) });
    expect(f.row(session.id).autoRoute?.decision).not.toHaveProperty('role');
    expect(eventLogLines(f.row(session.id)).some(line => line.type === 'status' && line.text.startsWith('Auto chose') && line.text.includes('asked for the high level'))).toBe(true);
    await finishTurn(f, session.id);
    await f.manager.sendInput(session.id, 'and the tests');
    expect(routeCalls).toHaveLength(1);
  });

  it('applies a level and thinking level the second message asks for, and then holds them', async () => {
    const { f, routeCalls, answers } = autoFixture();
    const { session } = await f.bindNew({ codexProfile: 'auto' });
    answers.push(routed('gpt-6.1-terra', 'GPT-6.1 Terra', 'high'));
    await f.manager.sendInput(session.id, 'hi, a question about the exporter');
    await finishTurn(f, session.id);

    answers.push(askedLevel('gpt-6-astra', 'GPT-6 Astra', 'medium', 'ultra', 'medium'));
    await f.manager.sendInput(session.id, 'use ultra with medium thinking');
    expect(routeCalls[1]!.slice(3, 5)).toEqual(['--latest-message', 'use ultra with medium thinking']);
    expect(sentTurns(f, session.conversationRef).at(-1)).toMatchObject({ text: 'use ultra with medium thinking', model: 'gpt-6-astra', effort: 'medium' });
    expect(f.row(session.id).autoRoute).toEqual({ routePending: false, decision: expect.objectContaining({ level: 'ultra', requestedEffort: 'medium' }) });
    await finishTurn(f, session.id);
    await f.manager.sendInput(session.id, 'third');
    expect(routeCalls).toHaveLength(2);
  });

  it('treats a thinking level alone as final too, keeping the role the router read', async () => {
    const { f, routeCalls, answers } = autoFixture();
    const { session } = await f.bindNew({ codexProfile: 'auto' });
    answers.push(routed('gpt-6.1-terra', 'GPT-6.1 Terra', 'xhigh', { requested_effort: 'xhigh' }));
    await f.manager.sendInput(session.id, 'think hard about the exporter');
    expect(f.row(session.id).autoRoute).toEqual({ routePending: false, decision: expect.objectContaining({ role: 'implementer', requestedEffort: 'xhigh' }) });
    expect(f.row(session.id).autoRoute?.decision).not.toHaveProperty('level');
    await finishTurn(f, session.id);
    await f.manager.sendInput(session.id, 'next');
    expect(routeCalls).toHaveLength(1);
  });
});

describe('Switching to and from Auto', () => {
  it('pressing H after Auto clears the Auto state and later messages are not routed', async () => {
    const { f, routeCalls, answers } = autoFixture();
    const { session } = await f.bindNew({ codexProfile: 'auto' });
    answers.push(routed('gpt-6.1-terra', 'GPT-6.1 Terra', 'low'));
    await f.manager.sendInput(session.id, 'first');
    f.plugin.instance!.sessions[0]!.completeTurn();
    await expect.poll(() => f.row(session.id).isWorking).toBe(false);

    await f.manager.requestModelProfile(session.id, 'high');
    await expect.poll(() => f.row(session.id).codexProfile).toBe('high');
    expect(f.row(session.id).autoRoute).toBeUndefined();
    await f.manager.sendInput(session.id, 'second');
    expect(routeCalls).toHaveLength(1);
    expect(sentTurns(f, session.conversationRef).at(-1)).toMatchObject({ model: 'gpt-6.1-sol', effort: 'xhigh' });
  });

  it('pressing A on a High session keeps its model until the next message is routed', async () => {
    const { f, routeCalls, answers } = autoFixture();
    const { session } = await f.bindNew({ codexProfile: 'high' });
    const pressed = await f.manager.requestModelProfile(session.id, 'auto');
    expect(pressed.session.modelProfileRequest).toMatchObject({ profile: 'auto', autoRoute: { routePending: true } });
    await expect.poll(() => f.row(session.id).codexProfile).toBe('auto');
    expect(f.row(session.id)).toMatchObject({ modelProfileRequest: undefined, autoRoute: { routePending: true } });
    expect(f.plugin.instance!.sessions[0]!.options.model).toBe('gpt-6.1-sol');

    answers.push(routed('gpt-6.1-terra', 'GPT-6.1 Terra', 'low'));
    await f.manager.sendInput(session.id, 'now route me');
    expect(routeCalls).toHaveLength(1);
    expect(sentTurns(f, session.conversationRef)[0]).toMatchObject({ model: 'gpt-6.1-terra', effort: 'low' });
  });
});

describe('Provisional Auto choices', () => {
  const provisional = (model: string, label: string, effort: string) => routed(model, label, effort, { provisional: true, classifier: { status: 'cannot_tell', role_choice: 'implementer', role_probabilities: { implementer: 0.4 }, difficulty_choice: 'lighter' } });

  it('records the flag, keeps the next prompt waiting to be routed, and remembers the text it saw', async () => {
    const { f, answers } = autoFixture();
    const { session } = await f.bindNew({ codexProfile: 'auto' });
    answers.push(provisional('gpt-6-luna', 'GPT-6 Luna', 'low'));
    await f.manager.sendInput(session.id, 'hmm, look at this');
    expect(sentTurns(f, session.conversationRef)[0]).toMatchObject({ model: 'gpt-6-luna', effort: 'low' });
    expect(f.row(session.id).autoRoute).toMatchObject({
      routePending: true, routedPrompts: 1, previousPrompt: 'hmm, look at this',
      decision: { source: 'router', provisional: true, launchName: 'gpt-6-luna', role: 'implementer', rolePercent: 40, difficulty: 'lighter', classifierStatus: 'cannot_tell' },
    });
  });

  it('routes again on the next prompt from the new prompt and the earlier one, newest first, and applies a changed model', async () => {
    const { f, routeCalls, answers } = autoFixture();
    const { session } = await f.bindNew({ codexProfile: 'auto' });
    answers.push(provisional('gpt-6-luna', 'GPT-6 Luna', 'low'));
    await f.manager.sendInput(session.id, 'first, vague');
    await finishTurn(f, session.id);

    answers.push(routed('gpt-6.1-sol', 'GPT-6.1 Sol', 'high')); // a clear answer this time
    await f.manager.sendInput(session.id, 'second, rewrite the export module');
    expect(routeCalls).toHaveLength(2);
    // The new prompt first, then the earlier one (the fixture's provider has no transcript to read a reply from).
    expect(routeCalls[1]).toEqual(['route', '--task', 'second, rewrite the export module\n\nfirst, vague', '--latest-message', 'second, rewrite the export module', '--launcher', 'console', '--provider', 'openai', '--json']);
    expect(sentTurns(f, session.conversationRef).at(-1)).toMatchObject({ text: 'second, rewrite the export module', model: 'gpt-6.1-sol', effort: 'high' });
    expect(f.row(session.id).autoRoute).toEqual({ routePending: false, decision: expect.objectContaining({ launchName: 'gpt-6.1-sol', role: 'implementer' }) });
    expect(f.row(session.id).autoRoute?.decision).not.toHaveProperty('provisional');
    // A clear result ends the re-routing.
    await finishTurn(f, session.id);
    await f.manager.sendInput(session.id, 'third');
    expect(routeCalls).toHaveLength(2);
  });

  it('adds the start of the last assistant reply, read from the provider\'s transcript, between the two prompts', async () => {
    const wo = stubWo();
    const reply = 'I read the export module and found three problems with how it batches rows. '.repeat(20);
    const asked: string[] = [];
    const transcriptProvider = { ...provider, getConversation: async (_project: unknown, ref: string) => {
      asked.push(ref);
      return { summary: {} as never, messages: [
        { id: '1', provider: 'codex' as const, role: 'user' as const, lifecycle: 'durable' as const, text: 'first, vague', timestamp: '2026-11-01T10:00:00Z', conversationRef: ref, source: 'history-file' as const },
        { id: '2', provider: 'codex' as const, role: 'assistant' as const, lifecycle: 'durable' as const, text: reply, timestamp: '2026-11-01T10:00:05Z', conversationRef: ref, source: 'history-file' as const },
      ] };
    } };
    const f = structuredSessionFixture({ manager: { modelProfiles: wo.service }, provider: transcriptProvider });
    open.push(f);
    const { session } = await f.bindNew({ codexProfile: 'auto' });
    wo.answers.push(provisional('gpt-6-luna', 'GPT-6 Luna', 'low'));
    await f.manager.sendInput(session.id, 'first, vague');
    await finishTurn(f, session.id);
    wo.answers.push(routed('gpt-6.1-sol', 'GPT-6.1 Sol', 'high'));
    await f.manager.sendInput(session.id, 'now do it properly');
    const task = wo.routeCalls[1]![2]!;
    expect(task).toBe(`now do it properly\n\n${reply.trim().slice(0, 500)}\n\nfirst, vague`);
    expect(asked.at(-1)).toBe(f.row(session.id).resumeConversationRef);
  });

  it('keeps the model without a status line when the new routing picks the same one, and goes on while it stays provisional', async () => {
    const { f, routeCalls, answers } = autoFixture();
    const { session } = await f.bindNew({ codexProfile: 'auto' });
    answers.push(provisional('gpt-6-luna', 'GPT-6 Luna', 'low'));
    await f.manager.sendInput(session.id, 'one');
    await finishTurn(f, session.id);
    const statusLines = () => eventLogLines(f.row(session.id)).filter(line => line.type === 'status' && line.text.startsWith('Auto chose')).length;
    const before = statusLines();

    answers.push(provisional('gpt-6-luna', 'GPT-6 Luna', 'low'));
    await f.manager.sendInput(session.id, 'two');
    expect(routeCalls).toHaveLength(2);
    expect(f.row(session.id).autoRoute).toMatchObject({ routePending: true, routedPrompts: 2, previousPrompt: 'two', decision: { provisional: true } });
    expect(sentTurns(f, session.conversationRef).at(-1)).toMatchObject({ model: 'gpt-6-luna', effort: 'low' });
    expect(statusLines()).toBe(before);
  });

  it('stops after three provisional routings, keeps the last choice and marks it final', async () => {
    const { f, routeCalls, answers } = autoFixture();
    const { session } = await f.bindNew({ codexProfile: 'auto' });
    answers.push(provisional('gpt-6-luna', 'GPT-6 Luna', 'low'));
    await f.manager.sendInput(session.id, 'one');
    await finishTurn(f, session.id);
    answers.push(provisional('gpt-6.1-terra', 'GPT-6.1 Terra', 'medium'));
    await f.manager.sendInput(session.id, 'two');
    await finishTurn(f, session.id);
    expect(f.row(session.id).autoRoute).toMatchObject({ routePending: true, routedPrompts: 2 });
    answers.push(provisional('gpt-6.1-sol', 'GPT-6.1 Sol', 'medium'));
    await f.manager.sendInput(session.id, 'three');
    expect(routeCalls).toHaveLength(3);
    // The third provisional answer is applied, then kept as the final choice.
    expect(sentTurns(f, session.conversationRef).at(-1)).toMatchObject({ model: 'gpt-6.1-sol', effort: 'medium' });
    expect(f.row(session.id).autoRoute).toMatchObject({ routePending: false, decision: { launchName: 'gpt-6.1-sol', provisional: false } });
    expect(f.row(session.id).autoRoute?.routedPrompts).toBeUndefined();

    await finishTurn(f, session.id);
    await f.manager.sendInput(session.id, 'four');
    expect(routeCalls).toHaveLength(3);
    expect(sentTurns(f, session.conversationRef).at(-1)).toMatchObject({ model: 'gpt-6.1-sol' });
  });

  it('keeps the first guess when the router fails on a re-route, counting the attempt', async () => {
    const { f, routeCalls, answers } = autoFixture();
    const { session } = await f.bindNew({ codexProfile: 'auto' });
    answers.push(provisional('gpt-6-luna', 'GPT-6 Luna', 'low'));
    await f.manager.sendInput(session.id, 'one');
    await finishTurn(f, session.id);
    answers.push(Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM' }));
    await f.manager.sendInput(session.id, 'two');
    expect(routeCalls).toHaveLength(2);
    // No drop to Medium: the message runs on the model the session has.
    expect(sentTurns(f, session.conversationRef).at(-1)).toMatchObject({ text: 'two', model: 'gpt-6-luna', effort: 'low' });
    expect(f.row(session.id).autoRoute).toMatchObject({ routePending: true, routedPrompts: 2, previousPrompt: 'two', decision: { source: 'router', provisional: true, launchName: 'gpt-6-luna' } });
    expect(eventLogLines(f.row(session.id)).some(line => line.type === 'status' && /Auto could not re-route \(timed out after 8 s\)\. Keeping GPT-6 Luna/.test(line.text))).toBe(true);
  });

  it('keeps checking after a clear first routing when the second answer is still provisional, up to three routed prompts counting the first', async () => {
    const { f, routeCalls, answers } = autoFixture();
    const { session } = await f.bindNew({ codexProfile: 'auto' });
    answers.push(routed('gpt-6.1-terra', 'GPT-6.1 Terra', 'low'));
    await f.manager.sendInput(session.id, 'one');
    await finishTurn(f, session.id);
    expect(f.row(session.id).autoRoute).toMatchObject({ routePending: true, routedPrompts: 1, decision: { launchName: 'gpt-6.1-terra' } });

    answers.push(provisional('gpt-6-luna', 'GPT-6 Luna', 'low'));
    await f.manager.sendInput(session.id, 'two');
    await finishTurn(f, session.id);
    expect(f.row(session.id).autoRoute).toMatchObject({ routePending: true, routedPrompts: 2, decision: { launchName: 'gpt-6-luna', provisional: true } });

    answers.push(provisional('gpt-6.1-sol', 'GPT-6.1 Sol', 'medium'));
    await f.manager.sendInput(session.id, 'three');
    expect(routeCalls).toHaveLength(3);
    // The third routed prompt ends it, whatever the answer: the choice is kept and marked final.
    expect(f.row(session.id).autoRoute).toMatchObject({ routePending: false, decision: { launchName: 'gpt-6.1-sol', provisional: false } });
    await finishTurn(f, session.id);
    await f.manager.sendInput(session.id, 'four');
    expect(routeCalls).toHaveLength(3);
    expect(sentTurns(f, session.conversationRef).map(turn => turn.model)).toEqual(['gpt-6.1-terra', 'gpt-6-luna', 'gpt-6.1-sol', 'gpt-6.1-sol']);
  });

  it('ends after the second prompt when the router fails that check on a clear first choice, keeping the choice', async () => {
    const { f, routeCalls, answers } = autoFixture();
    const { session } = await f.bindNew({ codexProfile: 'auto' });
    answers.push(routed('gpt-6.1-terra', 'GPT-6.1 Terra', 'low'));
    await f.manager.sendInput(session.id, 'one');
    await finishTurn(f, session.id);
    answers.push(Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM' }));
    await f.manager.sendInput(session.id, 'two');
    expect(sentTurns(f, session.conversationRef).at(-1)).toMatchObject({ text: 'two', model: 'gpt-6.1-terra', effort: 'low' });
    expect(f.row(session.id).autoRoute).toMatchObject({ routePending: false, decision: { source: 'router', launchName: 'gpt-6.1-terra' } });
    await finishTurn(f, session.id);
    await f.manager.sendInput(session.id, 'three');
    expect(routeCalls).toHaveLength(2);
  });

  it('starts counting afresh when A is pressed again', async () => {
    const { f, routeCalls, answers } = autoFixture();
    const { session } = await f.bindNew({ codexProfile: 'auto' });
    answers.push(provisional('gpt-6-luna', 'GPT-6 Luna', 'low'));
    await f.manager.sendInput(session.id, 'one');
    await finishTurn(f, session.id);
    await f.manager.requestModelProfile(session.id, 'auto');
    expect(f.row(session.id).autoRoute).toMatchObject({ routePending: true, decision: { provisional: true } });
    expect(f.row(session.id).autoRoute?.routedPrompts).toBeUndefined();
    answers.push(routed('gpt-6.1-sol', 'GPT-6.1 Sol', 'high'));
    await f.manager.sendInput(session.id, 'two');
    // Routed from the new prompt alone: pressing A discarded the notes of the provisional run.
    expect(routeCalls[1]![2]).toBe('two');
  });
});

describe('Auto fallback when the provider rejects the routed model', () => {
  it('falls back once to Medium and delivers a queued message when the provider rejects the routed model', async () => {
    const { f, answers } = autoFixture();
    const { session } = await f.bindNew({ codexProfile: 'auto' });
    answers.push(routed('gpt-6-luna', 'GPT-6 Luna', 'low'));
    f.thread(session.conversationRef).failNextSend = new SendRejectedError('Codex does not offer the model gpt-6-luna.', 'model');

    const result = await f.manager.sendKeystrokes(session.id, {
      keys: ['Enter'],
      submittedText: 'check why waltium.com fails on public wifi',
      submissionId: randomUUID(),
    });
    expect(result.queuedInput).toBeUndefined();
    expect(sentTurns(f, session.conversationRef)).toEqual([
      expect.objectContaining({ text: 'check why waltium.com fails on public wifi', model: 'gpt-6-luna', effort: 'low' }),
      expect.objectContaining({ text: 'check why waltium.com fails on public wifi', model: 'gpt-6.1-terra', effort: 'high' }),
    ]);
    expect(f.row(session.id).queuedInputs).toBeUndefined();
    expect(f.row(session.id)).toMatchObject({
      codexProfile: 'auto',
      autoRoute: {
        routePending: false,
        decision: {
          source: 'fallback',
          model: 'gpt-6.1-terra',
          effort: 'high',
          launchName: 'gpt-6.1-terra',
          warning: 'Auto unavailable: Codex does not offer the model gpt-6-luna. Using Medium.',
        },
      },
    });
    expect(eventLogLines(f.row(session.id)).some(line => line.type === 'status' && line.text.includes('Auto unavailable: Codex does not offer the model gpt-6-luna. Using Medium.'))).toBe(true);
  });

  it('does not fall back on non-model rejections such as missing attachments', async () => {
    const { f, answers } = autoFixture();
    const { session } = await f.bindNew({ codexProfile: 'auto' });
    answers.push(routed('gpt-6-luna', 'GPT-6 Luna', 'low'));
    f.thread(session.conversationRef).failNextSend = new SendRejectedError('An attached image is missing or cannot be read, so the message was not sent.', 'attachment');

    const result = await f.manager.sendKeystrokes(session.id, {
      keys: ['Enter'],
      submittedText: 'look at this screenshot',
      submissionId: randomUUID(),
    });
    expect(result.queuedInput).toMatchObject({ state: 'failed', reason: expect.stringContaining('attached image is missing') });
    expect(sentTurns(f, session.conversationRef)).toHaveLength(1);
    expect(f.row(session.id).autoRoute?.decision?.source).toBe('router');
  });

  it('does not fall back to Medium when the person explicitly chose a fixed profile', async () => {
    const { f } = autoFixture();
    const { session } = await f.bindNew({ codexProfile: 'low' });
    f.thread(session.conversationRef).failNextSend = new SendRejectedError('Codex does not offer the model gpt-6-luna.', 'model');

    const result = await f.manager.sendKeystrokes(session.id, {
      keys: ['Enter'],
      submittedText: 'run on low explicitly',
      submissionId: randomUUID(),
    });
    expect(result.queuedInput).toMatchObject({ state: 'failed', reason: 'Codex does not offer the model gpt-6-luna.' });
    expect(sentTurns(f, session.conversationRef)).toHaveLength(1);
  });

  it('fails cleanly without looping when Medium also rejects the model', async () => {
    const { f, answers } = autoFixture();
    const { session } = await f.bindNew({ codexProfile: 'auto' });
    answers.push(routed('gpt-6-luna', 'GPT-6 Luna', 'low'));
    const transport = f.thread(session.conversationRef);
    const originalSendTurn = transport.sendTurn.bind(transport);
    transport.sendTurn = async (input) => {
      transport.calls.push({ method: 'sendTurn', args: [input] });
      throw new SendRejectedError(`Codex does not offer the model ${input.model}.`, 'model');
    };
    try {
      const result = await f.manager.sendKeystrokes(session.id, {
        keys: ['Enter'],
        submittedText: 'still rejected on medium',
        submissionId: randomUUID(),
      });
      expect(result.queuedInput).toMatchObject({ state: 'failed', reason: 'Codex does not offer the model gpt-6.1-terra.' });
      expect(sentTurns(f, session.conversationRef).map(turn => turn.model)).toEqual(['gpt-6-luna', 'gpt-6.1-terra']);
      expect(f.row(session.id).autoRoute?.decision?.source).toBe('fallback');
    } finally {
      transport.sendTurn = originalSendTurn;
    }
  });
});
