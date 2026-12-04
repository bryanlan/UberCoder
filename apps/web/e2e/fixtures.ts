import { PROVIDERS, PROVIDER_NAMES, type ConversationSummary, type ProjectSummary, type ProviderId } from '@agent-console/shared';

/**
 * The provider tree of a fixture project, with an entry for every provider the Console knows.
 * The server always sends all of them; a fixture that lists providers by hand breaks the page
 * as soon as a provider is added, so build it from the shared list instead.
 */
export function fixtureProviders(conversations: Partial<Record<ProviderId, ConversationSummary[]>> = {}): ProjectSummary['providers'] {
  return Object.fromEntries(PROVIDERS.map(id => [id, { id, label: PROVIDER_NAMES[id], conversations: conversations[id] ?? [] }])) as ProjectSummary['providers'];
}
