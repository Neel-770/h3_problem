/**
 * LowCast binary WebSocket client.
 * Handles binary message transport, framing, room/JWT/identity query params,
 * automatic reconnects (halted on moderation kick 4003), and connection state.
 */
import {
  EventType,
  EventHeader,
  packFrame,
  unpackHeader,
  encodeJoin,
  DEFAULT_CONFIG,
} from "@lowcast/shared";

export type FrameHandler = (
  header: EventHeader,
  payload: Uint8Array,
  rawFrame: Uint8Array,
) => void;
export type StatusHandler = (connected: boolean, closeCode?: number) => void;

export interface NetworkOptions {
  roomCode?: string;
  token?: string;
  wsPort?: number;
  displayName?: string;
  clientId?: string;
}

export class NetworkClient {
  private ws: WebSocket | null = null;
  private readonly role: "teacher" | "student";
  private readonly roomCode: string;
  private token?: string;
  private displayName?: string;
  private clientId?: string;
  private readonly frameHandlers: Set<FrameHandler> = new Set();
  private readonly statusHandlers: Set<StatusHandler> = new Set();
  private reconnectTimer: number | null = null;
  private isExplicitlyClosed = false;
  private readonly baseWsUrl: string;

  constructor(role: "teacher" | "student", options: NetworkOptions = {}) {
    this.role = role;
    this.roomCode = options.roomCode || "room-101";
    this.token = options.token;
    this.displayName = options.displayName;
    this.clientId = options.clientId;

    const envWsUrl = process.env.NEXT_PUBLIC_WS_URL;
    if (envWsUrl) {
      this.baseWsUrl = envWsUrl.replace(/\/$/, "");
    } else {
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const host = window.location.hostname || "localhost";
      const wsPort = options.wsPort ?? DEFAULT_CONFIG.network.wsPort;
      this.baseWsUrl = `${protocol}//${host}:${wsPort}`;
    }
  }

  public setToken(token?: string): void {
    this.token = token;
  }

  public setIdentity(displayName?: string, clientId?: string): void {
    this.displayName = displayName;
    this.clientId = clientId;
  }

  private buildWsUrl(): string {
    const params = new URLSearchParams({
      role: this.role,
      room: this.roomCode,
    });
    if (this.token) params.set("token", this.token);
    if (this.displayName) params.set("name", this.displayName);
    if (this.clientId) params.set("uid", this.clientId);
    return `${this.baseWsUrl}?${params.toString()}`;
  }

  /**
   * Connects to the relay server.
   */
  public connect(): void {
    this.isExplicitlyClosed = false;
    try {
      this.ws = new WebSocket(this.buildWsUrl());
      this.ws.binaryType = "arraybuffer";

      this.ws.onopen = () => {
        console.log(
          `[NetworkClient] Connected as ${this.role} (room: ${this.roomCode})`,
        );
        this.notifyStatus(true);
        this.sendHandshake();
      };

      this.ws.onmessage = (event: MessageEvent) => {
        if (!(event.data instanceof ArrayBuffer)) {
          console.warn("[NetworkClient] Received non-binary message, skipping");
          return;
        }

        const raw = new Uint8Array(event.data);
        if (raw.byteLength < 9) return;

        try {
          const header = unpackHeader(raw);
          const payload = raw.subarray(9);
          for (const handler of this.frameHandlers) {
            handler(header, payload, raw);
          }
        } catch (err) {
          console.error("[NetworkClient] Error parsing incoming frame:", err);
        }
      };

      this.ws.onclose = (ev: CloseEvent) => {
        this.notifyStatus(false, ev.code);
        if (ev.code === 4003) {
          this.isExplicitlyClosed = true;
          return;
        }
        if (!this.isExplicitlyClosed) {
          this.scheduleReconnect();
        }
      };

      this.ws.onerror = (err) => {
        console.error("[NetworkClient] WebSocket error:", err);
      };
    } catch (err) {
      console.error("[NetworkClient] Connection failure:", err);
      this.scheduleReconnect();
    }
  }

  private sendHandshake(): void {
    const payload = encodeJoin({
      role: this.role,
      clientVersion: 100,
      roomCode: this.roomCode,
      displayName: this.displayName,
      clientId: this.clientId,
    });
    this.send(EventType.JOIN, 0, payload);
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    console.log("[NetworkClient] Reconnecting in 1.5s...");
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, 1500);
  }

  /**
   * Packs and transmits a binary frame.
   */
  public send(
    type: EventType,
    timestamp: number,
    payload: Uint8Array = new Uint8Array(0),
  ): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }

    const frame = packFrame(type, 0, timestamp, payload);
    this.ws.send(frame.buffer);
    return true;
  }

  public onFrame(handler: FrameHandler): () => void {
    this.frameHandlers.add(handler);
    return () => this.frameHandlers.delete(handler);
  }

  public onStatus(handler: StatusHandler): () => void {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  }

  private notifyStatus(connected: boolean, closeCode?: number): void {
    for (const h of this.statusHandlers) h(connected, closeCode);
  }

  public close(): void {
    this.isExplicitlyClosed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.ws?.close();
  }
}
