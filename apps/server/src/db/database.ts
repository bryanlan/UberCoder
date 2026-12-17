import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { cacheStatements, observeSqlite, type OperationObserver } from '../runtime/slow-operations.js';
import { migrateDatabase } from './schema.js';
import { AuthSessionsRepo } from './repos/auth-sessions.js';
import { BoundSessionsRepo } from './repos/bound-sessions.js';
import { ConversationIndexRepo, pickPreferredConversation } from './repos/conversation-index.js';
import { MetaRepo } from './repos/meta.js';
import { PendingConversationsRepo } from './repos/pending-conversations.js';
import { SearchIndexRepo } from './repos/search-index.js';
import { TypedInputRecordsRepo } from './repos/typed-input-records.js';
import { TitleOverridesRepo } from './repos/title-overrides.js';
import { TranscriptParseCacheRepo } from './repos/transcript-parse-cache.js';
import { UiPreferencesRepo } from './repos/ui-preferences.js';

export { pickPreferredConversation };
export type { ConversationSearchIndexChunk, ConversationSearchStateRow } from './repos/search-index.js';

export class AppDatabase {
  readonly sqlite: Database.Database;
  readonly meta: MetaRepo;
  readonly conversationIndex: ConversationIndexRepo;
  readonly searchIndex: SearchIndexRepo;
  readonly titleOverrides: TitleOverridesRepo;
  readonly pendingConversations: PendingConversationsRepo;
  readonly boundSessions: BoundSessionsRepo;
  readonly authSessions: AuthSessionsRepo;
  readonly uiPreferences: UiPreferencesRepo;
  readonly transcriptParseCache: TranscriptParseCacheRepo;
  readonly typedInputRecords: TypedInputRecordsRepo;

  private historyRevisionCounter = 0;
  private pendingRevisionCounter = 0;
  private boundSessionRevisionCounter = 0;
  private lastIndexedAtRevisionCounter = 0;
  private readonly providerHistoryRevisions = new Map<string, number>();

  constructor(databasePath: string, observe?: OperationObserver) {
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    this.sqlite = new Database(databasePath);
    cacheStatements(this.sqlite);
    if (observe) observeSqlite(this.sqlite, 'main', observe);
    this.sqlite.pragma('journal_mode = WAL');
    this.sqlite.pragma('foreign_keys = ON');
    this.sqlite.pragma('cache_size = -65536');
    migrateDatabase(this.sqlite);

    const bumpProviderHistory = (projectSlug: string, provider: string): void => {
      this.historyRevisionCounter += 1;
      const key = `${projectSlug}\0${provider}`;
      this.providerHistoryRevisions.set(key, (this.providerHistoryRevisions.get(key) ?? 0) + 1);
    };
    const bumpTitleOverride = (projectSlug: string, provider: string): void => {
      bumpProviderHistory(projectSlug, provider);
      this.pendingRevisionCounter += 1;
    };

    this.meta = new MetaRepo(this.sqlite, (key) => {
      if (key === 'lastIndexedAt') {
        this.lastIndexedAtRevisionCounter += 1;
      }
    });
    this.conversationIndex = new ConversationIndexRepo(this.sqlite, bumpProviderHistory);
    this.searchIndex = new SearchIndexRepo(this.sqlite);
    this.titleOverrides = new TitleOverridesRepo(this.sqlite, bumpTitleOverride);
    this.pendingConversations = new PendingConversationsRepo(this.sqlite, () => {
      this.pendingRevisionCounter += 1;
    });
    this.boundSessions = new BoundSessionsRepo(this.sqlite, () => {
      this.boundSessionRevisionCounter += 1;
    });
    this.authSessions = new AuthSessionsRepo(this.sqlite);
    this.uiPreferences = new UiPreferencesRepo(this.sqlite);
    this.transcriptParseCache = new TranscriptParseCacheRepo(this.sqlite);
    this.typedInputRecords = new TypedInputRecordsRepo(this.sqlite);
  }

  /** Monotonic revision of external commits from any other SQLite connection. */
  getExternalDataVersion(): number {
    return Number(this.sqlite.pragma('data_version', { simple: true }) ?? 0);
  }

  /** Monotonic revision for one project/provider's indexed history and title overrides. */
  getProviderHistoryRevision(projectSlug: string, provider: string): number {
    return this.providerHistoryRevisions.get(`${projectSlug}\0${provider}`) ?? 0;
  }

  /** Combined revision token covering every table that feeds the HTTP project tree. */
  getTreeDataRevision(): string {
    return `${this.getExternalDataVersion()}:${this.historyRevisionCounter}:${this.pendingRevisionCounter}:${this.boundSessionRevisionCounter}:${this.lastIndexedAtRevisionCounter}`;
  }

  close(): void {
    void this.searchIndex.close();
    this.sqlite.close();
  }

  isOpen(): boolean {
    return this.sqlite.open;
  }

  transaction<T>(fn: () => T): T {
    return this.sqlite.transaction(fn)();
  }
}
