/**
 * LowCast binary WebSocket client.
 * Handles binary message transport, framing, automatic reconnects,
 * and connection state notifications.
 */
import { EventType, EventHeader, packFrame, unpackHeader, DEFAULT_CONFIG } from '@lowcast/shared';

export type FrameHandler = (header: EventHeader, payload: Uint8Array, rawFrame: Uint8Array) => void;
export type StatusHandler = (connected: boolean) => void;

export class NetworkClient {
  private ws: WebSocket | null = null;
  private readonly role: 'teacher' | 'student';
  private readonly frameHandlers: Set<FrameHandler> = new Set();
  private readonly statusHandlers: Set<StatusHandler> = new Set();
  private reconnectTimer: number | null = null;
  private isExplicitlyClosed = false;
  private wsUrl: string;

  constructor(role: 'teacher' | 'student', wsPort = DEFAULT_CONFIG.network.wsPort) {
    this.role = role;
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const host = window.location.hostname || 'localhost';
    this.wsUrl = `${protocol}//${host}:${wsPort}?role=${role}`;
  }

  /**
   * Connects to the relay server.
   */
  public connect(): void {
    this.isExplicitlyClosed = false;
    try {
      this.ws = new WebSocket(this.wsUrl);
      this.ws.binaryType = 'arraybuffer';

      this.ws.onopen = () => {
        console.log(`[NetworkClient] Connected as ${this.role}`);
        this.notifyStatus(true);

        // Send JOIN handshake
        this.sendHandshake();
      };

      this.ws.onmessage = (event: MessageEvent) => {
        if (!(event.data instanceof ArrayBuffer)) {
          console.warn('[NetworkClient] Received non-binary message, skipping');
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
          console.error('[NetworkClient] Error parsing incoming frame:', err);
        }
      };

      this.ws.onclose = () => {
        this.notifyStatus(false);
        if (!this.isExplicitlyClosed) {
          this.scheduleReconnect();
        }
      };

      this.ws.onerror = (err) => {
        console.error('[NetworkClient] WebSocket error:', err);
      };
    } catch (err) {
      console.error('[NetworkClient] Connection failure:', err);
      this.scheduleReconnect();
    }
  }

  private sendHandshake(): void {
    // JOIN payload: [role: 1 byte (0=student, 1=teacher), version: 2 bytes]
    const payload = new Uint8Array([this.role === 'teacher' ? 1 : 0, 0, 100]);
    this.send(EventType.JOIN, 0, payload);
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    console.log('[NetworkClient] Reconnecting in 1.5s...');
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, 1500);
  }

  /**
   * Packs and transmits a binary frame.
   */
  public send(type: EventType, timestamp: number, payload: Uint8Array = new Uint8Array(0)): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      console.warn('[NetworkClient] Cannot send: WebSocket not open');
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

  private notifyStatus(connected: boolean): void {
    for (const h of this.statusHandlers) h(connected);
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
