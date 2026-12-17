import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import type { ProjectSummary } from '@agent-console/shared';
import { ExplorerPane } from './ExplorerPane';

function projectWithHistory(): ProjectSummary {
  return {
    slug: 'demo',
    directoryName: 'demo',
    displayName: 'Demo',
    path: '/srv/demo',
    tags: [],
    allowedLocalhostPorts: [],
    providers: {
      codex: {
        id: 'codex',
        label: 'Codex',
        conversations: [
          {
            ref: 'c-1',
            kind: 'history',
            projectSlug: 'demo',
            provider: 'codex',
            title: 'Recent Codex Chat',
            updatedAt: '2026-12-16T00:00:00.000Z',
            isBound: false,
            degraded: false,
          },
        ],
        history: {
          totalHistoryCount: 120,
          totalConversationCount: 125,
          hasMoreHistory: true,
          nextCursor: 'cursor-1',
          historyRevision: 'rev-1',
        },
      },
      claude: {
        id: 'claude',
        label: 'Claude',
        conversations: [],
        history: {
          totalHistoryCount: 15,
          totalConversationCount: 15,
          hasMoreHistory: true,
          nextCursor: 'cursor-claude',
          historyRevision: 'rev-claude',
        },
      },
      grok: { id: 'grok', label: 'Grok', conversations: [] },
      vibe: { id: 'vibe', label: 'Mistral Vibe', conversations: [] },
      antigravity: { id: 'antigravity', label: 'Antigravity', conversations: [] },
    },
  };
}

describe('ExplorerPane', () => {
  it('shows server total conversation counts on the projects overview and provider cards', () => {
    const project = projectWithHistory();
    const { rerender } = render(
      <MemoryRouter>
        <ExplorerPane projects={[project]} />
      </MemoryRouter>,
    );
    expect(screen.getByText('140 conversations')).toBeInTheDocument();

    rerender(
      <MemoryRouter>
        <ExplorerPane projects={[project]} project={project} />
      </MemoryRouter>,
    );
    expect(screen.getByText('125 indexed conversations')).toBeInTheDocument();
    expect(screen.getByText('15 indexed conversations')).toBeInTheDocument();
  });

  it('offers Load older for the selected provider when additional history exists', () => {
    const project = projectWithHistory();
    const onLoadOlder = vi.fn(async () => undefined);
    render(
      <MemoryRouter>
        <ExplorerPane
          projects={[project]}
          project={project}
          selectedProvider="codex"
          providerHistoryState={{
            hasMoreHistory: true,
            loading: false,
            loadedCount: 1,
            totalCount: 125,
          }}
          onLoadOlderProviderHistory={onLoadOlder}
        />
      </MemoryRouter>,
    );

    const button = screen.getByRole('button', { name: 'Load older (1 of 125)' });
    fireEvent.click(button);
    expect(onLoadOlder).toHaveBeenCalledWith('demo', 'codex');
  });
});
