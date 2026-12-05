import { io } from 'socket.io-client';
import type { Socket } from 'socket.io-client';
import type {
  AckResponse,
  AgentStatus,
  Card,
  ClientToServerEvents,
  Column,
  ContextUpdate,
  NodeInfo,
  Project,
  ServerToClientEvents,
  SyncPayload,
} from '../../src/shared/ws-protocol';

type AppSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

const ACK_TIMEOUT_MS = 30_000;

interface ServerEventHandler {
  applySync(data: SyncPayload): void;
  applyCardUpdate(data: Card): void;
  applyCardDeleted(id: number): void;
  applyProjectUpdate(data: Project): void;
  applyProjectDeleted(id: number): void;
  applySessionMessage(cardId: number, message: unknown): void;
  applyAgentStatus(data: AgentStatus): void;
  applyContextUpdate(data: ContextUpdate): void;
  applyNodesUpdate(nodes: NodeInfo[]): void;
  applyReconnect(): void | Promise<void>;
}

function serverEventHandler(): ServerEventHandler | undefined {
  return (globalThis as { __rootStore?: ServerEventHandler }).__rootStore;
}

export function getWsClient(): WsClient {
  const target = globalThis as { __wsClient?: WsClient };
  target.__wsClient ??= new WsClient();
  return target.__wsClient;
}

export class WsClient {
  readonly socket: AppSocket;
  private subscribedColumns: Column[] = [];
  private disposed = false;
  private hasConnectedOnce = false;

  constructor() {
    this.socket = io({
      withCredentials: true,
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 30_000,
      reconnectionAttempts: Infinity,
      timeout: 10_000,
    });

    this.socket.on('sync', (data) => serverEventHandler()?.applySync(data));
    this.socket.on('card:updated', (data) => serverEventHandler()?.applyCardUpdate(data));
    this.socket.on('card:deleted', (data) => serverEventHandler()?.applyCardDeleted(data.id));
    this.socket.on('project:updated', (data) => serverEventHandler()?.applyProjectUpdate(data));
    this.socket.on('project:deleted', (data) => serverEventHandler()?.applyProjectDeleted(data.id));
    this.socket.on('session:message', (data) => serverEventHandler()?.applySessionMessage(data.cardId, data.message));
    this.socket.on('agent:status', (data) => serverEventHandler()?.applyAgentStatus(data));
    this.socket.on('context:updated', (data) => serverEventHandler()?.applyContextUpdate(data));
    this.socket.on('nodes:updated', (nodes) => serverEventHandler()?.applyNodesUpdate(nodes));

    this.socket.on('connect', () => {
      const wasConnectedBefore = this.hasConnectedOnce;
      this.hasConnectedOnce = true;
      console.log('[ws] connected');
      if (!wasConnectedBefore) return;
      console.log('[ws] resumed connection');
      Promise.resolve(serverEventHandler()?.applyReconnect()).catch((err: unknown) => {
        console.error('[ws] reconnect handler error:', err);
      });
    });

    this.socket.io.on('reconnect', () => {
      console.log('[ws] reconnected');
    });

    this.socket.on('disconnect', (reason) => {
      console.log('[ws] disconnected:', reason);
    });

    this.socket.on('connect_error', (err) => {
      console.error('[ws] connect error:', err.message);
    });
  }

  get connected(): boolean {
    return this.socket.connected;
  }

  forceReconnect() {
    if (this.disposed) return;
    console.log('[ws] force reconnect requested');
    this.socket.disconnect().connect();
    this.socket.io.open();
  }

  getSubscribedColumns(): Column[] {
    return [...this.subscribedColumns];
  }

  async subscribe(columns: Column[]): Promise<SyncPayload | undefined> {
    this.subscribedColumns = columns;
    const res = await this.socket.timeout(ACK_TIMEOUT_MS).emitWithAck('subscribe', columns);
    if (res.error) {
      console.error('[ws] subscribe error:', res.error);
      return undefined;
    }
    return res.data;
  }

  /** Generic ack-based emit. Throws on error response or on a missing ack. */
  async emit(event: string, data: unknown): Promise<unknown> {
    let res: AckResponse;
    try {
      res = (await (this.socket as AppSocket)
        .timeout(ACK_TIMEOUT_MS)
        .emitWithAck(event as keyof ClientToServerEvents, data as never)) as AckResponse;
    } catch (err) {
      console.error(`[ws] no ack for ${event} within ${ACK_TIMEOUT_MS}ms`, err);
      throw err;
    }
    if (res && typeof res === 'object' && 'error' in res && res.error) {
      throw new Error(res.error);
    }
    return res && typeof res === 'object' && 'data' in res ? res.data : undefined;
  }

  dispose() {
    this.disposed = true;
    this.socket.disconnect();
  }
}
