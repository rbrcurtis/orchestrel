import { makeAutoObservable, runInAction } from 'mobx';
import { getWsClient, type WsClient } from '../lib/ws-client';
import { BoardStore } from './board-store';
import { CardStore } from './card-store';
import { ConfigStore } from './config-store';
import { ProjectStore } from './project-store';
import { ProviderConfigStore } from './provider-config-store';
import { SessionStore } from './session-store';
import { isProjectHidden, readProjectFilter } from '../lib/project-filter';
import type {
  AgentStatus,
  Card,
  Column,
  ContextUpdate,
  NodeInfo,
  Project,
  SyncPayload,
  User,
} from '../../src/shared/ws-protocol';

function cardHasVisibleProject(store: RootStore, projectId: number | null): boolean {
  return projectId != null && store.projects.getProject(projectId) != null;
}

export class RootStore {
  currentUser: User | null = null;
  readonly board: BoardStore;
  readonly cards: CardStore;
  readonly config: ConfigStore;
  readonly projects: ProjectStore;
  readonly sessions: SessionStore;
  readonly providerConfig: ProviderConfigStore;
  readonly ws: WsClient;
  private boardSyncVersion = 0;
  private syncingBoard = false;
  private pendingCardEvents: Array<{ type: 'updated'; card: Card } | { type: 'deleted'; id: number }> = [];

  constructor() {
    this.board = new BoardStore(this);
    this.cards = new CardStore();
    this.config = new ConfigStore();
    this.projects = new ProjectStore();
    this.sessions = new SessionStore();
    this.providerConfig = new ProviderConfigStore();
    this.ws = getWsClient();

    makeAutoObservable<this, 'boardSyncVersion' | 'syncingBoard' | 'pendingCardEvents'>(this, {
      ws: false,
      board: false,
      cards: false,
      config: false,
      projects: false,
      sessions: false,
      providerConfig: false,
      boardSyncVersion: false,
      syncingBoard: false,
      pendingCardEvents: false,
    });

    this.cards.setOnCardChange((card, previousColumn) =>
      this.sessions.handleCardColumn(card.id, card.column, previousColumn),
    );

    if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
      Notification.requestPermission();
    }
  }

  applySync(data: SyncPayload): void {
    if (this.currentUser && this.currentUser.id !== data.user?.id) this.sessions.clearCacheIdentity();
    this.currentUser = data.user ?? null;
    this.projects.hydrate(data.projects, true, data.users);
    this.cards.hydrate(
      data.cards.filter((card) => cardHasVisibleProject(this, card.projectId)),
      true,
      this.ws.getSubscribedColumns(),
    );
    this.config.hydrateNodes(data.nodes);
  }

  applyCardUpdate(data: Card): void {
    if (this.syncingBoard) {
      this.pendingCardEvents.push({ type: 'updated', card: data });
      return;
    }
    if (!cardHasVisibleProject(this, data.projectId)) return;
    this.notifyReviewMove(data);
    this.cards.mergeCard(data);
  }

  applyCardDeleted(id: number): void {
    if (this.syncingBoard) {
      this.pendingCardEvents.push({ type: 'deleted', id });
      return;
    }
    this.cards.handleDeleted(id);
  }

  applyProjectUpdate(data: Project): void {
    this.projects.handleUpdated(data);
  }

  applyProjectDeleted(id: number): void {
    this.projects.handleDeleted(id);
  }

  applySessionMessage(cardId: number, message: unknown): void {
    this.sessions.ingestSdkMessage(cardId, message);
  }

  applyAgentStatus(data: AgentStatus): void {
    this.sessions.handleAgentStatus(data);
  }

  applyContextUpdate(data: ContextUpdate): void {
    this.sessions.handleContextUpdated(data);
  }

  applyNodesUpdate(nodes: NodeInfo[]): void {
    this.config.hydrateNodes(nodes);
  }

  async applyReconnect(): Promise<void> {
    const columns = this.ws.getSubscribedColumns();
    if (columns.length > 0) await this.syncBoard(columns);
    await this.sessions.resubscribeAll();
  }

  subscribe(columns: Column[]) {
    void this.syncBoard(columns);
  }

  dispose() {
    this.ws.dispose();
  }

  private async syncBoard(columns: Column[]): Promise<void> {
    const version = ++this.boardSyncVersion;
    this.syncingBoard = true;
    const data = await this.ws.subscribe(columns);
    if (version !== this.boardSyncVersion) return;

    runInAction(() => {
      if (data) this.applySync(data);

      const events = this.pendingCardEvents;
      this.pendingCardEvents = [];
      this.syncingBoard = false;
      for (const event of events) {
        if (event.type === 'updated') this.applyCardUpdate(event.card);
        else this.applyCardDeleted(event.id);
      }
    });
  }

  private notifyReviewMove(data: Card): void {
    const previous = this.cards.getCard(data.id);
    if (
      data.column !== 'review' ||
      !previous ||
      previous.column === 'review' ||
      document.visibilityState === 'visible' ||
      document.hasFocus() ||
      Notification.permission !== 'granted' ||
      isProjectHidden(readProjectFilter(), data.projectId)
    )
      return;
    const notification = new Notification(data.title, { body: 'moved to review' });
    notification.onclick = () => {
      window.focus();
      window.dispatchEvent(new CustomEvent('orchestrel:focus-card', { detail: { cardId: data.id } }));
    };
  }
}
