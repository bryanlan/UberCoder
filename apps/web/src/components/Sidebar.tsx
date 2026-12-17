import { Bot, Check, FolderTree, GripVertical, Link as LinkIcon, LoaderCircle, Menu, Orbit, Pencil, Play, Plus, RefreshCcw, Search, Sparkles, Wind, X, Zap } from 'lucide-react';
import { Link, useLocation } from 'react-router-dom';
import { compareConversationPlacement, PROVIDERS, PROVIDER_NAMES, type ConversationSearchResult, type FixedModelProfileKey, type ProjectSummary, type ProviderId, type RunFailure, type TreeResponse } from '@agent-console/shared';
import clsx from 'clsx';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type ReactNode } from 'react';
import { api } from '../lib/api';
import { copyTextToClipboard } from '../lib/clipboard';
import { deriveSidebarProjects, type SidebarProject } from '../features/navigation/sidebar-projects';
import { conversationStatusClasses, getConversationStatusColor } from '../features/navigation/work-status';
import { useSidebarWidth } from '../features/navigation/useSidebarWidth';
import { MOBILE_LAYOUT_QUERY, useMediaQuery } from '../lib/useMediaQuery';
import { TitleTooltip } from './TitleTooltip';
import { StartComposer } from './StartComposer';
import { PROVIDER_ICONS } from '../lib/provider-icons';
import { startConversationDrag } from '../features/conversation/agent-reference';
import type { ProjectHistoryViewState } from '../features/navigation/useProjectHistory';

const enabledToggleClassName = 'border-emerald-500/45 bg-emerald-500/12 text-emerald-300 hover:border-emerald-400/50 hover:bg-emerald-500/16';

function providerMeta(provider: ProviderId) {
  return { label: PROVIDER_NAMES[provider], icon: PROVIDER_ICONS[provider] };
}

interface SidebarProps {
  tree?: TreeResponse;
  open: boolean;
  onClose: () => void;
  workMode: boolean;
  onToggleWorkMode: () => void;
  activeOnly: boolean;
  onToggleActiveOnly: () => void;
  recentActivity?: boolean;
  recentActivitySortEnabled: boolean;
  manualProjectOrder: string[];
  onToggleRecentActivity: () => void;
  onReorderProjects: (sourceSlug: string, targetSlug: string) => Promise<void>;
  onNewConversation: (projectSlug: string, provider: ProviderId) => void;
  /** Provider-neutral Start: resolves true when the chat was created. */
  onStartConversation: (projectSlug: string, prompt: string, level?: FixedModelProfileKey) => Promise<boolean>;
  onRenameProject: (project: ProjectSummary, displayName?: string) => Promise<boolean>;
  onRebindConversation: (projectSlug: string, provider: ProviderId, conversationRef: string) => Promise<boolean>;
  onRenameConversation: (projectSlug: string, provider: ProviderId, conversationRef: string, title: string) => Promise<boolean>;
  onCloseConversation: (projectSlug: string, provider: ProviderId, conversationRef: string) => Promise<boolean>;
  creatingConversationKey?: string;
  renamingProjectKey?: string;
  rebindingConversationKey?: string;
  renamingConversationKey?: string;
  closingConversationKey?: string;
  updatingUiPreferences: boolean;
  onRefresh: () => void;
  refreshing: boolean;
  getProjectHistoryState?: (projectSlug: string) => ProjectHistoryViewState;
  onLoadOlderProjectHistory?: (projectSlug: string) => Promise<void>;
}

type ConversationItem = ProjectSummary['providers'][ProviderId]['conversations'][number];

function formatRelativeAge(timestamp: string | undefined, nowMs: number): string {
  const parsed = timestamp ? Date.parse(timestamp) : Number.NaN;
  if (!Number.isFinite(parsed)) {
    return 'unknown';
  }
  const ageSeconds = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (ageSeconds < 60) {
    return 'just now';
  }
  const ageMinutes = Math.floor(ageSeconds / 60);
  if (ageMinutes < 60) {
    return `${ageMinutes}m ago`;
  }
  const ageHours = Math.floor(ageMinutes / 60);
  if (ageHours < 48) {
    return `${ageHours}h ago`;
  }
  const ageDays = Math.floor(ageHours / 24);
  return `${ageDays}d ago`;
}

function useNowMs(intervalMs = 30_000): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return nowMs;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getHighlightTerms(query: string): string[] {
  const seen = new Set<string>();
  const terms = query
    .normalize('NFKC')
    .match(/[\p{L}\p{N}_]+/gu) ?? [];
  return terms
    .filter((term) => term.length > 1 || /^\d$/.test(term))
    .filter((term) => {
      const key = term.toLowerCase();
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    })
    .slice(0, 12);
}

function renderHighlightedText(text: string, query: string): ReactNode {
  const terms = getHighlightTerms(query);
  if (terms.length === 0) {
    return text;
  }
  const pattern = new RegExp(`(${terms.map(escapeRegExp).join('|')})`, 'igu');
  return text.split(pattern).map((part, index) => (
    terms.some((term) => term.toLowerCase() === part.toLowerCase())
      ? <span key={`${part}:${index}`} className="rounded bg-sky-400/20 text-sky-100">{part}</span>
      : part
  ));
}

function SearchResultsPanel({
  query,
  results,
  loading,
  error,
  onClose,
}: {
  query: string;
  results: ConversationSearchResult[];
  loading: boolean;
  error?: string;
  onClose: () => void;
}) {
  const nowMs = useNowMs();
  if (!query.trim()) {
    return null;
  }
  if (loading && results.length === 0) {
    return (
      <div className="flex items-center gap-2 px-3 py-4 text-sm text-slate-400">
        <LoaderCircle className="h-4 w-4 animate-spin" />
        Searching...
      </div>
    );
  }
  if (error && results.length === 0) {
    return <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-3 text-sm text-rose-100">{error}</div>;
  }
  if (results.length === 0) {
    return <div className="rounded-xl border border-dashed border-slate-700 px-3 py-4 text-sm text-slate-400">No matching chats.</div>;
  }
  return (
    <div className="space-y-4">
      {(loading || error) && (
        <div className={clsx(
          'flex items-center gap-2 px-2 text-xs',
          error ? 'text-rose-300' : 'text-slate-500',
        )}>
          {loading && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
          {error ? error : 'Refreshing results...'}
        </div>
      )}
      <div className="space-y-1">
        {results.map((result) => {
          const meta = providerMeta(result.provider);
          const ProviderIcon = meta.icon;
          return (
            <section key={`${result.projectSlug}:${result.provider}:${result.conversationRef}:${result.timestamp}`}>
              <Link
                to={`/projects/${encodeURIComponent(result.projectSlug)}`}
                onClick={onClose}
                className="flex min-w-0 items-center gap-2 rounded-xl px-2 py-1.5 text-slate-100 transition hover:bg-slate-800/60"
              >
                <FolderTree className="h-4 w-4 shrink-0 text-sky-300" />
                <TitleTooltip text={result.projectDisplayName} className="min-w-0 flex-1 truncate font-medium" />
              </Link>
              <div className="ml-7 border-l border-slate-800 pl-3">
                <Link
                  to={`/projects/${encodeURIComponent(result.projectSlug)}/${result.provider}/${encodeURIComponent(result.conversationRef)}`}
                  draggable
                  onDragStart={(event) => startConversationDrag(event, { projectSlug: result.projectSlug, provider: result.provider, conversationRef: result.conversationRef })}
                  title="Drag into a message to reference this agent"
                  onClick={onClose}
                  className="block rounded-xl px-3 py-2 text-sm text-slate-300 transition hover:bg-slate-800/70 hover:text-white"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span className={clsx('h-2.5 w-2.5 shrink-0 rounded-full', result.isBound ? 'bg-emerald-400' : 'border border-slate-700 bg-transparent')} />
                    <ProviderIcon className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                    <TitleTooltip text={result.conversationTitle} className="min-w-0 flex-1 truncate font-medium text-slate-100">
                      {renderHighlightedText(result.conversationTitle, query)}
                    </TitleTooltip>
                  </div>
                  <div className="mt-1 text-xs uppercase text-slate-500">{meta.label} · {formatRelativeAge(result.conversationUpdatedAt, nowMs)}</div>
                  <p className="mt-1 line-clamp-3 break-words text-xs leading-5 text-slate-400">
                    {renderHighlightedText(result.snippet, query)}
                  </p>
                </Link>
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}

function ConversationLink({
  nowMs,
  project,
  provider,
  conversationRef,
  title,
  excerpt,
  prefixLabel,
  isBound,
  canRebind,
  onClose,
  onRebindConversation,
  onRenameConversation,
  onCloseConversation,
  rebinding,
  renaming,
  closing,
  closeDisabled,
  lastInteractionAt,
  lastResponseAt,
  sessionStatus,
  isWorking,
  manualSuspendedAt,
  pressureSuspendedAt,
  idleSuspendedAt,
  runFailure,
  failedQueuedInput,
  autoTrackedAt,
  launchContext,
  agentControlled,
}: {
  nowMs: number;
  project: ProjectSummary;
  provider: ProviderId;
  conversationRef: string;
  title: string;
  excerpt?: string;
  prefixLabel?: string;
  isBound: boolean;
  canRebind: boolean;
  onClose: () => void;
  onRebindConversation: (projectSlug: string, provider: ProviderId, conversationRef: string) => Promise<boolean>;
  onRenameConversation: (projectSlug: string, provider: ProviderId, conversationRef: string, title: string) => Promise<boolean>;
  onCloseConversation: (projectSlug: string, provider: ProviderId, conversationRef: string) => Promise<boolean>;
  rebinding: boolean;
  renaming: boolean;
  closing: boolean;
  closeDisabled: boolean;
  lastInteractionAt?: string;
  lastResponseAt?: string;
  sessionStatus?: import('@agent-console/shared').BoundSessionStatus;
  isWorking: boolean;
  manualSuspendedAt?: string;
  pressureSuspendedAt?: string;
  idleSuspendedAt?: string;
  runFailure?: RunFailure;
  failedQueuedInput?: import('@agent-console/shared').SessionQueuedInput;
  autoTrackedAt?: string;
  launchContext?: import('@agent-console/shared').AgentLaunchContext;
  agentControlled?: { launcherName: string };
}) {
  const location = useLocation();
  const launcherName = launchContext?.launcherName ?? agentControlled?.launcherName;
  const [editing, setEditing] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const rowRef = useRef<HTMLDivElement | null>(null);
  const href = `/projects/${encodeURIComponent(project.slug)}/${provider}/${encodeURIComponent(conversationRef)}`;
  const active = location.pathname === href;
  const suspended = Boolean(manualSuspendedAt || pressureSuspendedAt || idleSuspendedAt);
  const restoreError = isBound && sessionStatus === 'error';
  const sendError = isBound && Boolean(failedQueuedInput);
  const indicatorClassName = restoreError || (sendError && !isWorking)
    ? 'bg-rose-500'
    : conversationStatusClasses[getConversationStatusColor(isBound, lastResponseAt, isWorking, nowMs, runFailure)];

  async function submitRename(): Promise<void> {
    const nextTitle = draftTitle.trim();
    if (!nextTitle || nextTitle === title) {
      setDraftTitle('');
      setEditing(false);
      return;
    }
    const saved = await onRenameConversation(project.slug, provider, conversationRef, nextTitle);
    if (saved) {
      setEditing(false);
    }
  }

  if (editing) {
    return (
      <div className={clsx(
        'rounded-xl border px-3 py-2',
        active ? 'border-sky-400/40 bg-sky-500/10' : 'border-slate-800 bg-slate-950/70',
      )}>
        <input
          type="text"
          value={draftTitle}
          onChange={(event) => setDraftTitle(event.target.value)}
          onKeyDown={async (event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              await submitRename();
            }
            if (event.key === 'Escape') {
              event.preventDefault();
              setDraftTitle('');
              setEditing(false);
            }
          }}
          autoFocus
          aria-label="New conversation name"
          placeholder="New conversation name"
          disabled={renaming}
          className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100 outline-none transition focus:border-sky-400 disabled:cursor-not-allowed disabled:opacity-60"
        />
        <div className="mt-2 flex justify-end gap-2">
          <button
            type="button"
            onClick={() => {
              setDraftTitle('');
              setEditing(false);
            }}
            className="rounded-lg border border-slate-700 p-2 text-slate-300 transition hover:border-slate-500 hover:bg-slate-800"
            aria-label="Cancel rename"
          >
            <X className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => void submitRename()}
            disabled={renaming || !draftTitle.trim()}
            className="rounded-lg border border-sky-400/40 bg-sky-500/10 p-2 text-sky-100 transition hover:bg-sky-500/20 disabled:cursor-not-allowed disabled:opacity-60"
            aria-label="Save conversation title"
          >
            <Check className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    );
  }

  return (
    <div ref={rowRef} className="group relative flex items-center gap-1">
      <Link
        to={href}
        onClick={onClose}
        draggable
        onDragStart={(event) => startConversationDrag(event, { projectSlug: project.slug, provider, conversationRef })}
        title="Drag into a message to reference this agent"
        className={clsx(
          'flex min-w-0 flex-1 items-center gap-2 rounded-xl px-3 py-2 text-sm transition',
          active ? 'bg-sky-500/15 text-sky-100' : 'text-slate-300 hover:bg-slate-800/70 hover:text-white',
        )}
      >
        <span
          className={clsx('h-2.5 w-2.5 shrink-0 rounded-full', indicatorClassName)}
          title={[
            !isBound ? 'History' : restoreError ? 'Restore failed · select to retry' : isWorking ? 'AI is thinking' : sendError ? 'Message not sent · open to review' : runFailure ? (runFailure.status === 'retrying' ? 'Retrying after provider error' : runFailure.status === 'scheduled' ? 'Retry scheduled after provider error' : 'Provider stopped · review failure') : lastResponseAt ? `Ready for you · response ${formatRelativeAge(lastResponseAt, nowMs)}` : 'No completed response yet',
            pressureSuspendedAt ? 'Suspended to free memory · select to resume' : manualSuspendedAt ? 'Suspended · select to resume' : idleSuspendedAt ? 'Asleep after extended idle · select to resume' : undefined,
            `Last activity: ${formatRelativeAge(lastInteractionAt, nowMs)}`,
            autoTrackedAt ? `Auto-tracked: ${formatRelativeAge(autoTrackedAt, nowMs)}` : undefined,
          ].filter(Boolean).join(' · ')}
        />
        {prefixLabel ? (
          <span className="shrink-0 text-[10px] font-semibold uppercase tracking-[0.18em] text-slate-500">{prefixLabel}</span>
        ) : null}
        <div className="min-w-0 flex-1">
          <TitleTooltip text={title} className="line-clamp-1 min-w-0" />
          <div className="mobile-chat-preview mt-0.5 hidden truncate text-xs text-slate-500">{excerpt || (restoreError ? 'Restore failed · select to retry' : sendError ? 'Message not sent · open to review' : suspended ? 'Select to resume' : !isBound ? 'History' : runFailure ? 'Check session status' : isWorking ? 'Working' : 'Ready')}</div>
          {(launcherName || restoreError || suspended || sendError || runFailure) && (
            <div className="mt-0.5 flex flex-wrap items-center gap-1">
              {launcherName && <span className="hidden shrink-0 text-[10px] text-sky-300 md:inline" title={`Launched by ${launcherName} under Bryan's standing grants`}>Launched by {launcherName.slice(0, 24)}</span>}
              {restoreError ? <span className="shrink-0 rounded bg-rose-500/15 px-1.5 text-xs text-rose-200">Restore failed</span> : suspended && <span className="shrink-0 rounded bg-slate-700/70 px-1.5 text-xs text-slate-200">Suspended</span>}
              {failedQueuedInput && <span className="shrink-0 rounded bg-rose-500/15 px-1.5 text-xs text-rose-200" title={failedQueuedInput.reason}>Send failed</span>}
              {runFailure && <span className="shrink-0 rounded bg-amber-400/15 px-1.5 text-xs text-amber-200" title={runFailure.message}>
                {runFailure.status === 'scheduled' ? 'Retry scheduled' : runFailure.status === 'retrying' ? 'Retrying' : 'Stopped'}
              </span>}
            </div>
          )}
        </div>
      </Link>
      <div className="relative">
        <button
          type="button"
          onClick={() => setMenuOpen((current) => !current)}
          className="rounded-lg border border-transparent p-2 text-slate-500 opacity-0 transition hover:border-slate-700 hover:bg-slate-800 hover:text-slate-200 group-hover:opacity-100 group-focus-within:opacity-100"
          aria-label={`Conversation actions for ${title}`}
        >
          <Menu className="h-3.5 w-3.5" />
        </button>
        {menuOpen && (
          <div className="absolute right-0 top-full z-20 mt-1 min-w-[9rem] rounded-xl border border-slate-800 bg-slate-950/95 p-1 shadow-panel">
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                setDraftTitle('');
                setEditing(true);
              }}
              disabled={closing}
              className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm text-slate-200 transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Pencil className="h-3.5 w-3.5 text-slate-400" />
              Rename
            </button>
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                void onRebindConversation(project.slug, provider, conversationRef);
              }}
              disabled={!canRebind || rebinding || closing}
              className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm text-slate-200 transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5 text-slate-400" />
              {rebinding ? 'Rebinding…' : 'Rebind'}
            </button>
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                void onCloseConversation(project.slug, provider, conversationRef);
              }}
              disabled={!isBound || closeDisabled || rebinding}
              title={isBound ? 'Unload this session' : 'Session is already closed'}
              className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm text-slate-200 transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <X className="h-3.5 w-3.5 text-slate-400" />
              {closing ? 'Closing…' : 'Close'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function fallbackProjectDisplayName(project: Pick<ProjectSummary, 'path' | 'directoryName'>): string {
  const normalized = project.path.replace(/[\\/]+$/, '');
  const segments = normalized.split(/[\\/]/).filter(Boolean);
  return segments.at(-1) ?? project.directoryName;
}

function ProjectSection({
  project,
  nowMs,
  workMode,
  activeOnly,
  mobile = false,
  creatingConversationKey,
  creatingAnyConversation,
  enabledProviders,
  onNewConversation,
  onStartConversation,
  onRenameProject,
  renamingProject,
  onClose,
  manualOrderingEnabled,
  isDragTarget,
  onDragStartProject,
  onDragOverProject,
  onDropProject,
  onEndProjectDrag,
  onRebindConversation,
  onRenameConversation,
  onCloseConversation,
  rebindingConversationKey,
  renamingConversationKey,
  closingConversationKey,
  tailscaleIpv4,
  historyState,
  onLoadOlderHistory,
  mobileHasMoreToShow,
  onLoadMoreMobile,
}: {
  project: SidebarProject;
  nowMs: number;
  workMode: boolean;
  activeOnly: boolean;
  mobile?: boolean;
  creatingConversationKey?: string;
  creatingAnyConversation: boolean;
  /** Providers whose lane is on; a provider outside this list has no New conversation action. */
  enabledProviders: readonly ProviderId[];
  onNewConversation: (projectSlug: string, provider: ProviderId) => void;
  onStartConversation: (projectSlug: string, prompt: string, level?: FixedModelProfileKey) => Promise<boolean>;
  onRenameProject: (project: ProjectSummary, displayName?: string) => Promise<boolean>;
  renamingProject: boolean;
  onClose: () => void;
  manualOrderingEnabled: boolean;
  isDragTarget: boolean;
  onDragStartProject: (projectSlug: string) => void;
  onDragOverProject: (event: DragEvent<HTMLElement>, projectSlug: string) => void;
  onDropProject: (projectSlug: string) => void;
  onEndProjectDrag: () => void;
  onRebindConversation: (projectSlug: string, provider: ProviderId, conversationRef: string) => Promise<boolean>;
  onRenameConversation: (projectSlug: string, provider: ProviderId, conversationRef: string, title: string) => Promise<boolean>;
  onCloseConversation: (projectSlug: string, provider: ProviderId, conversationRef: string) => Promise<boolean>;
  rebindingConversationKey?: string;
  renamingConversationKey?: string;
  closingConversationKey?: string;
  tailscaleIpv4?: string;
  historyState?: ProjectHistoryViewState;
  onLoadOlderHistory?: () => Promise<void>;
  mobileHasMoreToShow?: boolean;
  onLoadMoreMobile?: () => void;
}) {
  const location = useLocation();
  const [editingProject, setEditingProject] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [draftName, setDraftName] = useState(project.displayName);
  const [showAllConversations, setShowAllConversations] = useState(false);
  const [startOpen, setStartOpen] = useState(false);

  useEffect(() => {
    if (workMode) {
      setShowAllConversations(false);
    }
  }, [workMode]);

  useEffect(() => {
    if (!editingProject) {
      setDraftName(project.displayName);
    }
  }, [editingProject, project.displayName]);

  async function submitProjectRename(): Promise<void> {
    const nextName = draftName.trim();
    const currentName = project.displayName.trim();
    if (nextName === currentName) {
      setEditingProject(false);
      return;
    }
    const saved = await onRenameProject(project, nextName || undefined);
    if (saved) {
      setEditingProject(false);
    }
  }

  async function handleCopyPortUrl(port: number): Promise<void> {
    const url = `${globalThis.location.origin}/proxy/${encodeURIComponent(project.slug)}/${port}/`;
    await copyTextToClipboard(url);
    setMenuOpen(false);
  }

  async function handleCopyTailscalePortUrl(port: number): Promise<void> {
    if (!tailscaleIpv4) {
      return;
    }
    const url = `http://${tailscaleIpv4}:${port}/`;
    await copyTextToClipboard(url);
    setMenuOpen(false);
  }

  const collapsedConversations = PROVIDERS
    .flatMap((provider) => project.combinedConversations
      .filter((conversation) => conversation.provider === provider)
      .slice(0, 2));

  const totalConversationCount = Math.max(
    historyState?.totalCount ?? project.combinedConversations.length,
    project.combinedConversations.length,
  );
  const hasMoreServerHistory = !workMode && Boolean(historyState?.hasMoreHistory);
  const loadingOlderHistory = historyState?.loading === true;
  const historyError = historyState?.error;

  const displayedConversations = workMode || mobile || showAllConversations
    ? project.combinedConversations
    : collapsedConversations;

  const hasHiddenConversations = !workMode && !mobile && (
    project.combinedConversations.length > collapsedConversations.length
    || hasMoreServerHistory
  );

  return (
    <section
      className={clsx('mb-4 rounded-2xl transition', isDragTarget && 'bg-slate-900/40 ring-1 ring-sky-400/40')}
      draggable={manualOrderingEnabled && !editingProject && !startOpen}
      onDragStart={() => onDragStartProject(project.slug)}
      onDragOver={(event) => onDragOverProject(event, project.slug)}
      onDrop={() => onDropProject(project.slug)}
      onDragEnd={onEndProjectDrag}
    >
      <div className="flex items-start justify-between gap-3">
        {editingProject ? (
          <div className="flex min-w-0 flex-1 items-start gap-2 rounded-xl border border-slate-800 bg-slate-950/70 px-2 py-2">
            <FolderTree className="mt-2 h-4 w-4 shrink-0 text-sky-300" />
            <div className="min-w-0 flex-1">
              <input
                type="text"
                value={draftName}
                onChange={(event) => setDraftName(event.target.value)}
                onKeyDown={async (event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    await submitProjectRename();
                  }
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    setDraftName(project.displayName);
                    setEditingProject(false);
                  }
                }}
                autoFocus
                disabled={renamingProject}
                placeholder={fallbackProjectDisplayName(project)}
                className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100 outline-none transition focus:border-sky-400 disabled:cursor-not-allowed disabled:opacity-60"
              />
              <div className="mt-2 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setDraftName(project.displayName);
                    setEditingProject(false);
                  }}
                  className="rounded-lg border border-slate-700 p-2 text-slate-300 transition hover:border-slate-500 hover:bg-slate-800"
                  aria-label="Cancel project rename"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => void submitProjectRename()}
                  disabled={renamingProject}
                  className="rounded-lg border border-sky-400/40 bg-sky-500/10 p-2 text-sky-100 transition hover:bg-sky-500/20 disabled:cursor-not-allowed disabled:opacity-60"
                  aria-label="Save project name"
                >
                  <Check className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </div>
        ) : mobile ? (
          <h2 className="flex min-h-11 min-w-0 flex-1 items-center gap-3 px-2 text-sm font-medium">
            <FolderTree className="h-4 w-4 shrink-0 text-sky-300" />
            <TitleTooltip text={project.displayName} className="min-w-0 truncate" />
          </h2>
        ) : (
          <Link
            to={`/projects/${encodeURIComponent(project.slug)}`}
            onClick={onClose}
            className={clsx(
              'flex min-w-0 flex-1 items-center gap-3 rounded-xl px-2 py-1.5 transition',
              location.pathname === `/projects/${encodeURIComponent(project.slug)}`
                ? 'bg-sky-500/10 text-sky-100'
                : 'text-slate-100 hover:bg-slate-800/60',
            )}
          >
            {manualOrderingEnabled && (
              <GripVertical className="h-4 w-4 shrink-0 cursor-grab text-slate-500" />
            )}
            <FolderTree className="h-4 w-4 shrink-0 text-sky-300" />
            <TitleTooltip text={project.displayName} className="min-w-0 flex-1 truncate font-medium" />
          </Link>
        )}
        {!editingProject ? (
          <div className="flex shrink-0 items-center gap-2">
            {project.tags.length > 0 && (
              <div className="hidden max-w-[8rem] flex-wrap justify-end gap-1.5 xl:flex">
                {project.tags.map((tag) => (
                  <span key={tag} className="rounded-full border border-slate-700 px-2 py-0.5 text-[11px] text-slate-300">{tag}</span>
                ))}
              </div>
            )}
            <div className="relative">
              <button
                type="button"
                onClick={() => setMenuOpen((current) => !current)}
                disabled={renamingProject}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 px-2 py-1 text-xs text-slate-200 transition hover:border-slate-500 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-60"
                aria-label={`Project actions for ${project.displayName}`}
              >
                <Menu className="h-3.5 w-3.5" />
              </button>
              {menuOpen && (
                <div className="absolute right-0 top-full z-20 mt-1 min-w-[14rem] rounded-xl border border-slate-800 bg-slate-950/95 p-1 shadow-panel">
                  <button
                    type="button"
                    onClick={() => {
                      setMenuOpen(false);
                      setEditingProject(true);
                    }}
                    disabled={renamingProject || creatingAnyConversation}
                    className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm text-slate-200 transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <Pencil className="h-3.5 w-3.5 text-slate-400" />
                    Rename project
                  </button>
                  {enabledProviders.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        setStartOpen(true);
                      }}
                      disabled={creatingAnyConversation}
                      title="Type a first message and Console picks the agent"
                      className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm text-slate-200 transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Play className="h-3.5 w-3.5 text-sky-300" />
                      Start a chat (agent picked for you)
                    </button>
                  )}
                  {enabledProviders.includes('codex') && (
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        onClose();
                        onNewConversation(project.slug, 'codex');
                      }}
                      disabled={creatingAnyConversation}
                      className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm text-slate-200 transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Sparkles className="h-3.5 w-3.5 text-sky-300" />
                      {creatingConversationKey === `${project.slug}:codex` ? 'Starting Codex…' : 'New Codex conversation'}
                    </button>
                  )}
                  {enabledProviders.includes('claude') && (
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        onClose();
                        onNewConversation(project.slug, 'claude');
                      }}
                      disabled={creatingAnyConversation}
                      className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm text-slate-200 transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Bot className="h-3.5 w-3.5 text-sky-300" />
                      {creatingConversationKey === `${project.slug}:claude` ? 'Starting Claude…' : 'New Claude conversation'}
                    </button>
                  )}
                  {enabledProviders.includes('grok') && (
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        onClose();
                        onNewConversation(project.slug, 'grok');
                      }}
                      disabled={creatingAnyConversation}
                      className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm text-slate-200 transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Zap className="h-3.5 w-3.5 text-sky-300" />
                      {creatingConversationKey === `${project.slug}:grok` ? 'Starting Grok…' : 'New Grok conversation'}
                    </button>
                  )}
                  {enabledProviders.includes('vibe') && (
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        onClose();
                        onNewConversation(project.slug, 'vibe');
                      }}
                      disabled={creatingAnyConversation}
                      className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm text-slate-200 transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Wind className="h-3.5 w-3.5 text-sky-300" />
                      {creatingConversationKey === `${project.slug}:vibe` ? 'Starting Mistral Vibe…' : 'New Mistral Vibe conversation'}
                    </button>
                  )}
                  {enabledProviders.includes('antigravity') && (
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        onClose();
                        onNewConversation(project.slug, 'antigravity');
                      }}
                      disabled={creatingAnyConversation}
                      className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm text-slate-200 transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Orbit className="h-3.5 w-3.5 text-sky-300" />
                      {creatingConversationKey === `${project.slug}:antigravity` ? 'Starting Antigravity…' : 'New Antigravity conversation'}
                    </button>
                  )}
                  {project.allowedLocalhostPorts.length > 0 && (
                    <div className="mt-1 border-t border-slate-800 pt-1">
                      {project.allowedLocalhostPorts.map((port) => (
                        <div key={port}>
                          {tailscaleIpv4 && (
                            <button
                              type="button"
                              onClick={() => {
                                void handleCopyTailscalePortUrl(port);
                              }}
                              className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm text-slate-200 transition hover:bg-slate-800"
                            >
                              <LinkIcon className="h-3.5 w-3.5 text-slate-400" />
                              {`Copy Tailscale URL :${port}`}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              void handleCopyPortUrl(port);
                            }}
                            className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm text-slate-200 transition hover:bg-slate-800"
                          >
                            <LinkIcon className="h-3.5 w-3.5 text-slate-400" />
                            {`Copy proxied URL :${port}`}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        ) : null}
      </div>
      {startOpen && (
        <div className="ml-7 border-l border-slate-800 pl-3">
          <StartComposer
            projectName={project.displayName}
            starting={creatingConversationKey === `${project.slug}:start`}
            disabled={creatingAnyConversation}
            onSend={(prompt, level) => onStartConversation(project.slug, prompt, level)}
            onClose={() => setStartOpen(false)}
          />
        </div>
      )}
      <div className="ml-7 mt-2 border-l border-slate-800 pl-3">
        {project.combinedConversations.length > 0 ? (
          <div className="space-y-1">
            {displayedConversations.map(({ provider, conversation, activityTimestamp, lastResponseAt, sessionStatus, isWorking, manualSuspendedAt, pressureSuspendedAt, idleSuspendedAt, autoTrackedAt, runFailure, failedQueuedInput, launchContext }) => (
              <ConversationLink
                key={`${provider}:${conversation.ref}`}
                nowMs={nowMs}
                project={project}
                provider={provider}
                conversationRef={conversation.ref}
                title={conversation.title}
                excerpt={conversation.excerpt}
                prefixLabel={`${provider.toUpperCase()}:`}
                isBound={conversation.isBound}
                canRebind={conversation.kind === 'history' && provider !== 'claude'}
                onClose={onClose}
                onRebindConversation={onRebindConversation}
                onRenameConversation={onRenameConversation}
                onCloseConversation={onCloseConversation}
                rebinding={rebindingConversationKey === `${project.slug}:${provider}:${conversation.ref}`}
                renaming={renamingConversationKey === `${project.slug}:${provider}:${conversation.ref}`}
                closing={closingConversationKey === `${project.slug}:${provider}:${conversation.ref}`}
                closeDisabled={Boolean(closingConversationKey)}
                lastInteractionAt={activityTimestamp}
                lastResponseAt={lastResponseAt}
                sessionStatus={sessionStatus}
                isWorking={isWorking}
                manualSuspendedAt={manualSuspendedAt}
                pressureSuspendedAt={pressureSuspendedAt}
                idleSuspendedAt={idleSuspendedAt}
                runFailure={runFailure}
                failedQueuedInput={failedQueuedInput}
                autoTrackedAt={autoTrackedAt}
                launchContext={launchContext}
                agentControlled={conversation.agentControlled}
              />
            ))}
            {hasHiddenConversations ? (
              <div className="ml-3 mt-1 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    const nextExpanded = !showAllConversations;
                    setShowAllConversations(nextExpanded);
                    if (
                      nextExpanded
                      && project.combinedConversations.length <= collapsedConversations.length
                      && hasMoreServerHistory
                      && onLoadOlderHistory
                    ) {
                      void onLoadOlderHistory();
                    }
                  }}
                  className="rounded-lg px-2 py-1 text-xs font-medium text-slate-400 transition hover:bg-slate-800 hover:text-slate-200"
                >
                  {showAllConversations
                    ? 'Show less'
                    : `Show all (${totalConversationCount})`}
                </button>
                {showAllConversations && hasMoreServerHistory ? (
                  <>
                    <span className="text-[11px] text-slate-500">
                      Showing {project.combinedConversations.length} of {totalConversationCount}
                    </span>
                    {onLoadOlderHistory ? (
                      <button
                        type="button"
                        disabled={loadingOlderHistory}
                        onClick={() => void onLoadOlderHistory()}
                        className="rounded-lg border border-slate-700 px-2 py-1 text-xs font-medium text-slate-300 transition hover:border-slate-500 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        {loadingOlderHistory ? 'Loading older…' : 'Load older'}
                      </button>
                    ) : null}
                  </>
                ) : null}
                {showAllConversations && historyError ? (
                  <span className="text-[11px] text-rose-300">{historyError}</span>
                ) : null}
              </div>
            ) : null}
            {!workMode && mobile && mobileHasMoreToShow && onLoadMoreMobile ? (
              <div className="ml-3 mt-1 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={loadingOlderHistory}
                  onClick={onLoadMoreMobile}
                  className="min-h-10 rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-300 transition hover:border-slate-500 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {loadingOlderHistory ? 'Loading older…' : `Load older (${project.combinedConversations.length} of ${totalConversationCount})`}
                </button>
                {historyError ? <span className="text-[11px] text-rose-300">{historyError}</span> : null}
              </div>
            ) : null}
          </div>
        ) : (
          <div className="px-3 py-2 text-sm text-slate-500">
            {workMode || activeOnly ? 'No active conversations.' : 'No conversations indexed yet.'}
          </div>
        )}
      </div>
    </section>
  );
}

/** One project in the phone-sized New chat picker: a button per way to start, and the Start box when it is open. */
function MobileNewChatCard({
  project,
  creatingConversationKey,
  creatingAnyConversation,
  enabledProviders,
  onNewConversation,
  onStartConversation,
  onStarted,
}: {
  project: ProjectSummary;
  creatingConversationKey?: string;
  creatingAnyConversation: boolean;
  enabledProviders: readonly ProviderId[];
  onNewConversation: SidebarProps['onNewConversation'];
  onStartConversation: SidebarProps['onStartConversation'];
  onStarted: () => void;
}) {
  const [startOpen, setStartOpen] = useState(false);
  const buttonClassName = 'min-h-11 min-w-[7rem] flex-1 rounded-xl border border-slate-700 text-sm text-sky-200 disabled:opacity-50';
  return (
    <section className="mb-3 rounded-xl border border-slate-800 p-3">
      <div className="mb-2 font-medium">{project.displayName}</div>
      <div className="flex flex-wrap gap-2">
        {enabledProviders.length > 0 && (
          <button type="button" aria-expanded={startOpen} disabled={creatingAnyConversation} onClick={() => setStartOpen(open => !open)} title="Type a first message and Console picks the agent" className={buttonClassName}>Start</button>
        )}
        {PROVIDERS.filter(provider => enabledProviders.includes(provider)).map(provider => (
          <button key={provider} type="button" disabled={creatingAnyConversation} onClick={() => onNewConversation(project.slug, provider)} className={buttonClassName}>{providerMeta(provider).label}</button>
        ))}
      </div>
      {startOpen && (
        <StartComposer
          projectName={project.displayName}
          starting={creatingConversationKey === `${project.slug}:start`}
          disabled={creatingAnyConversation}
          onSend={async (prompt, level) => {
            const started = await onStartConversation(project.slug, prompt, level);
            if (started) onStarted();
            return started;
          }}
          onClose={() => setStartOpen(false)}
        />
      )}
    </section>
  );
}

export function Sidebar({
  tree,
  open,
  onClose,
  workMode,
  onToggleWorkMode,
  activeOnly,
  onToggleActiveOnly,
  recentActivity = false,
  recentActivitySortEnabled,
  manualProjectOrder,
  onToggleRecentActivity,
  onReorderProjects,
  onNewConversation,
  onStartConversation,
  onRenameProject,
  onRebindConversation,
  onRenameConversation,
  onCloseConversation,
  creatingConversationKey,
  renamingProjectKey,
  rebindingConversationKey,
  renamingConversationKey,
  closingConversationKey,
  updatingUiPreferences,
  onRefresh,
  refreshing,
  getProjectHistoryState,
  onLoadOlderProjectHistory,
}: SidebarProps) {
  const isMobile = useMediaQuery(MOBILE_LAYOUT_QUERY);
  const nowMs = useNowMs();
  const [projectFilter, setProjectFilter] = useState('');
  const [mobileChatsPerProject, setMobileChatsPerProject] = useState(20);
  const [mobileExpandedLimits, setMobileExpandedLimits] = useState<Record<string, number>>({});
  const [newChatMode, setNewChatMode] = useState(false);
  useEffect(() => {
    if (!open) setNewChatMode(false);
  }, [open]);
  const { width, resizing, separatorProps } = useSidebarWidth(open);
  const creatingAnyConversation = Boolean(creatingConversationKey);
  const enabledProviders = tree?.structuredProviders ?? [];
  const [draggingProjectSlug, setDraggingProjectSlug] = useState<string>();
  const [dragOverProjectSlug, setDragOverProjectSlug] = useState<string>();
  const [searchQuery, setSearchQuery] = useState('');
  const [submittedSearchQuery, setSubmittedSearchQuery] = useState('');
  const [searchSubmissionVersion, setSearchSubmissionVersion] = useState(0);
  const trimmedSearchQuery = searchQuery.trim();
  const trimmedSubmittedSearchQuery = submittedSearchQuery.trim();
  const showingSubmittedSearchResults = Boolean(
    trimmedSubmittedSearchQuery
    && trimmedSearchQuery === trimmedSubmittedSearchQuery,
  );

  const networkInfoQuery = useQuery({
    queryKey: ['network-info'],
    queryFn: api.networkInfo,
    staleTime: 60_000,
  });
  const tailscaleIpv4 = networkInfoQuery.data?.tailscaleIpv4;

  const searchQueryResult = useQuery({
    queryKey: ['conversation-search', trimmedSubmittedSearchQuery, searchSubmissionVersion],
    queryFn: ({ signal }) => api.searchConversations(trimmedSubmittedSearchQuery, { limit: 24, signal }),
    enabled: Boolean(trimmedSubmittedSearchQuery),
  });
  const searchResults = showingSubmittedSearchResults ? searchQueryResult.data?.results ?? [] : [];
  const searchLoading = showingSubmittedSearchResults && searchQueryResult.isFetching;
  const searchError = showingSubmittedSearchResults && searchQueryResult.error instanceof Error
    ? searchQueryResult.error.message
    : undefined;

  function submitSearch(): void {
    setSubmittedSearchQuery(trimmedSearchQuery);
    setSearchSubmissionVersion((current) => current + 1);
  }

  function updateSearchQuery(value: string): void {
    setSearchQuery(value);
  }

  const projectOptions = tree?.projects ?? [];
  const effectiveProjectFilter = projectOptions.some((project) => project.slug === projectFilter)
    ? projectFilter
    : '';
  useEffect(() => {
    if (tree && projectFilter && !tree.projects.some((project) => project.slug === projectFilter)) {
      setProjectFilter('');
    }
  }, [tree, projectFilter]);

  const visibleProjects = useMemo(() => {
    const projects = deriveSidebarProjects({
      tree,
      workMode,
      recentActivitySortEnabled,
      manualProjectOrder,
      activeOnly,
      recentActivity,
      nowMs,
    });
    if (workMode) return projects;
    const filteredProjects = effectiveProjectFilter
      ? projects.filter(project => project.slug === effectiveProjectFilter)
      : projects;
    if (!isMobile) return filteredProjects;
    return filteredProjects.map(project => {
      const limit = Math.max(mobileChatsPerProject, mobileExpandedLimits[project.slug] ?? 0);
      return {
        ...project,
        combinedConversations: [...project.combinedConversations]
          .sort((a, b) => (
            b.activityTimestamp.localeCompare(a.activityTimestamp)
            || compareConversationPlacement(a.conversation, b.conversation)
          ))
          .slice(0, limit),
      };
    });
  }, [manualProjectOrder, recentActivitySortEnabled, tree, workMode, isMobile, effectiveProjectFilter, mobileChatsPerProject, mobileExpandedLimits, activeOnly, recentActivity, nowMs]);

  function handleProjectDrop(targetSlug: string): void {
    if (!draggingProjectSlug || draggingProjectSlug === targetSlug) {
      setDraggingProjectSlug(undefined);
      setDragOverProjectSlug(undefined);
      return;
    }
    void onReorderProjects(draggingProjectSlug, targetSlug);
    setDraggingProjectSlug(undefined);
    setDragOverProjectSlug(undefined);
  }
  return (
    <>
      {!isMobile && <div className={clsx('fixed inset-0 z-20 bg-slate-950/70 lg:hidden', open ? 'block' : 'hidden')} onClick={onClose} />}
      <aside aria-label="Chats" aria-hidden={!open} inert={!open} style={{ '--sidebar-width': `${width}px` } as CSSProperties} className={clsx(
        isMobile ? 'absolute inset-0 z-40 w-full' : 'fixed inset-y-0 left-0 z-30 max-w-[88vw] shrink-0 overflow-hidden backdrop-blur lg:relative lg:inset-y-auto lg:left-auto lg:z-0 lg:max-w-none',
        resizing ? 'transition-none' : 'transition-[transform,width,border-color]',
        isMobile ? (open ? 'translate-x-0' : '-translate-x-full') : open
          ? 'w-[22rem] translate-x-0 border-r border-slate-800 lg:w-[var(--sidebar-width)] lg:overflow-visible'
          : 'w-[22rem] -translate-x-full border-r border-slate-800 lg:w-0 lg:translate-x-0 lg:border-r-0',
      )}>
        <div className={clsx("flex h-full min-h-0 flex-col", isMobile ? "w-full bg-slate-950" : "w-[22rem] max-w-[88vw] bg-slate-950/95 lg:w-[var(--sidebar-width)] lg:max-w-none")}>
          <div className="flex items-center justify-between border-b border-slate-800 px-4 py-4">
            <div>
              <div className="text-lg font-semibold">{isMobile ? newChatMode ? "New chat" : "Chats" : "Agent Console"}</div>
              <div className="text-xs text-slate-400">{isMobile ? newChatMode ? "Choose a project and agent" : workMode ? "Work conversations by project" : "Browse conversations by project" : "project → provider → conversation"}</div>
            </div>
            <button
              type="button"
              onClick={onRefresh}
              className="rounded-xl border border-slate-700 p-2 text-slate-200 transition hover:border-slate-500 hover:bg-slate-800"
              aria-label="Refresh project tree"
            >
              <RefreshCcw className={clsx('h-4 w-4', refreshing && 'animate-spin')} />
            </button>
          </div>
          {isMobile && <div className="flex gap-2 border-b border-slate-800 px-4 py-2">
            <button type="button" onClick={() => { setNewChatMode(value => !value); setSearchQuery(''); setSubmittedSearchQuery(''); }} className="min-h-11 rounded-xl border border-sky-400/30 px-3 text-sm text-sky-200">{newChatMode ? 'Back to chats' : 'New chat'}</button>
            <button type="button" aria-label="Close chats" onClick={onClose} className="ml-auto min-h-11 min-w-11 rounded-xl border border-slate-700 p-2"><X className="mx-auto h-5 w-5" /></button>
          </div>}
          <div className="flex flex-wrap gap-2 border-b border-slate-800 px-4 py-3">
            <button
              type="button"
              onClick={onToggleWorkMode}
              aria-pressed={workMode}
              title="Show active, errored, or stopped work chats"
              className={clsx(
                isMobile && 'min-h-11',
                'rounded-full border px-3 py-1.5 text-xs font-medium transition',
                workMode
                  ? enabledToggleClassName
                  : 'border-slate-700 text-slate-300 hover:border-slate-500 hover:bg-slate-800',
              )}
            >
              Work Mode
            </button>
            <button
              type="button"
              onClick={onToggleActiveOnly}
              aria-pressed={activeOnly}
              disabled={!workMode}
              title="Show working chats and chats that are not suspended"
              className={clsx(
                isMobile && 'min-h-11',
                'rounded-full border px-3 py-1.5 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-60',
                activeOnly
                  ? enabledToggleClassName
                  : 'border-slate-700 text-slate-300 hover:border-slate-500 hover:bg-slate-800',
              )}
            >
              Active Only
            </button>
            <button
              type="button"
              onClick={onToggleRecentActivity}
              aria-pressed={recentActivity}
              title="Show working chats and chats with green, yellow, or amber status"
              disabled={!workMode}
              className={clsx(
                isMobile && 'min-h-11',
                'rounded-full border px-3 py-1.5 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-60',
                recentActivity
                  ? enabledToggleClassName
                  : 'border-slate-700 text-slate-300 hover:border-slate-500 hover:bg-slate-800',
              )}
            >
              Recent Activity
            </button>
            <div className="relative min-w-[13rem] flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
              <input
                type="search"
                value={searchQuery}
                onChange={(event) => updateSearchQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    submitSearch();
                  }
                }}
                placeholder="Search all chats"
                className="h-9 w-full rounded-full border border-slate-700 bg-slate-900/70 pl-9 pr-9 text-sm text-slate-100 outline-none transition placeholder:text-slate-500 focus:border-sky-400"
              />
              {searchQuery ? (
                <button
                  type="button"
                  onClick={() => {
                    updateSearchQuery('');
                    setSubmittedSearchQuery('');
                    setSearchSubmissionVersion((current) => current + 1);
                  }}
                  className="absolute right-2 top-1/2 rounded-full p-1 text-slate-500 transition -translate-y-1/2 hover:bg-slate-800 hover:text-slate-200"
                  aria-label="Clear search"
                  title="Clear search"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              ) : null}
            </div>
          </div>
          {!workMode && (!isMobile || !newChatMode) && !showingSubmittedSearchResults && (
            <div className={clsx('grid gap-3 border-b border-slate-800 px-4 py-3', isMobile ? 'grid-cols-2' : 'grid-cols-1')}>
              <label className="min-w-0 text-xs text-slate-400">
                Project
                <select
                  value={effectiveProjectFilter}
                  onChange={event => setProjectFilter(event.target.value)}
                  className={clsx(
                    'mt-1 w-full min-w-0 rounded-xl border border-slate-700 bg-slate-900 px-2 text-slate-100',
                    isMobile ? 'min-h-11 text-base' : 'h-9 text-sm',
                  )}
                >
                  <option value="">All projects</option>
                  {projectOptions.map(project => (
                    <option key={project.slug} value={project.slug}>{project.displayName}</option>
                  ))}
                </select>
              </label>
              {isMobile && (
                <label className="min-w-0 text-xs text-slate-400">
                  Chats per project
                  <select
                    value={mobileChatsPerProject}
                    onChange={event => {
                      setMobileChatsPerProject(Number(event.target.value));
                      setMobileExpandedLimits({});
                    }}
                    className="mt-1 min-h-11 w-full min-w-0 rounded-xl border border-slate-700 bg-slate-900 px-2 text-base text-slate-100"
                  >
                    {[5, 20, 50].map(limit => <option key={limit} value={limit}>{limit}</option>)}
                  </select>
                </label>
              )}
            </div>
          )}
          <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto overscroll-contain p-3">
            {isMobile && newChatMode ? (tree?.projects ?? []).map(project => (
              <MobileNewChatCard
                key={project.slug}
                project={project}
                creatingConversationKey={creatingConversationKey}
                creatingAnyConversation={creatingAnyConversation}
                enabledProviders={enabledProviders}
                onNewConversation={(projectSlug, provider) => { setNewChatMode(false); onClose(); onNewConversation(projectSlug, provider); }}
                onStartConversation={onStartConversation}
                onStarted={() => { setNewChatMode(false); onClose(); }}
              />
            )) : showingSubmittedSearchResults ? (
              <SearchResultsPanel
                query={trimmedSubmittedSearchQuery}
                results={searchResults}
                loading={searchLoading}
                error={searchError}
                onClose={onClose}
              />
            ) : visibleProjects.length ? visibleProjects.map((project) => {
              const projectHistoryState = getProjectHistoryState?.(project.slug);
              const totalLoadedForProject = PROVIDERS.reduce((sum, provider) => sum + project.providers[provider].conversations.length, 0);
              const mobileLimit = Math.max(mobileChatsPerProject, mobileExpandedLimits[project.slug] ?? 0);
              const mobileHasMoreToShow = isMobile && !workMode && (
                totalLoadedForProject > project.combinedConversations.length
                || Boolean(projectHistoryState?.hasMoreHistory)
              );
              return (
              <ProjectSection
                key={project.slug}
                project={project}
                nowMs={nowMs}
                workMode={workMode}
                activeOnly={activeOnly}
                mobile={isMobile}
                creatingConversationKey={creatingConversationKey}
                creatingAnyConversation={creatingAnyConversation}
                enabledProviders={enabledProviders}
                onNewConversation={onNewConversation}
                onStartConversation={onStartConversation}
                onRenameProject={onRenameProject}
                renamingProject={renamingProjectKey === project.slug}
                onClose={onClose}
                manualOrderingEnabled={!isMobile && !recentActivitySortEnabled && (workMode || !effectiveProjectFilter)}
                isDragTarget={dragOverProjectSlug === project.slug}
                onDragStartProject={setDraggingProjectSlug}
                onDragOverProject={(event, projectSlug) => {
                  if (recentActivitySortEnabled || draggingProjectSlug === projectSlug) {
                    return;
                  }
                  event.preventDefault();
                  setDragOverProjectSlug(projectSlug);
                }}
                onDropProject={handleProjectDrop}
                onEndProjectDrag={() => {
                  setDraggingProjectSlug(undefined);
                  setDragOverProjectSlug(undefined);
                }}
                onRebindConversation={onRebindConversation}
                onRenameConversation={onRenameConversation}
                onCloseConversation={onCloseConversation}
                rebindingConversationKey={rebindingConversationKey}
                renamingConversationKey={renamingConversationKey}
                closingConversationKey={closingConversationKey}
                tailscaleIpv4={tailscaleIpv4}
                historyState={projectHistoryState}
                onLoadOlderHistory={onLoadOlderProjectHistory ? () => onLoadOlderProjectHistory(project.slug) : undefined}
                mobileHasMoreToShow={mobileHasMoreToShow}
                onLoadMoreMobile={() => {
                  const nextLimit = mobileLimit + 50;
                  setMobileExpandedLimits((current) => ({ ...current, [project.slug]: nextLimit }));
                  if (totalLoadedForProject <= mobileLimit && projectHistoryState?.hasMoreHistory && onLoadOlderProjectHistory) {
                    void onLoadOlderProjectHistory(project.slug);
                  }
                }}
              />
              );
            }) : (
              <div className="rounded-2xl border border-dashed border-slate-700 p-6 text-sm text-slate-400">
                No active projects are visible yet. Check your config JSON and refresh.
              </div>
            )}
          </div>
        </div>
        {open && <div
          {...separatorProps}
          title="Drag to resize; double-click to reset"
          className={clsx(
            'absolute inset-y-0 -right-2 z-40 hidden w-2 cursor-col-resize touch-none select-none border-l-2 border-transparent transition-colors hover:border-sky-400 focus-visible:border-sky-400 focus-visible:outline-none lg:block',
            resizing && 'border-sky-400',
          )}
        />}
      </aside>
    </>
  );
}
