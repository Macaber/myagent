import * as http from 'node:http';
import { AcpTransport, MessageHandler } from './transport.js';
import { JsonRpcRequest, JsonRpcResponse, JsonRpcNotification, ACP_ERROR_CODES } from './types.js';
import { handleDashboardHttpRequest } from '../dashboard/dashboard-router.js';

export interface HttpTransportOptions {
  port?: number;
  host?: string;
  cors?: boolean;
  /**
   * Bearer token required for /rpc, /events and /api/dashboard/*.
   * Default from MYAGENT_HTTP_TOKEN. Unset = open local use.
   */
  authToken?: string;
  /**
   * Strict SSE: session-targeted messages are delivered ONLY to explicit
   * ?sessionId= subscribers (legacy broadcast clients stop receiving other
   * sessions' traffic). Default from MYAGENT_SSE_STRICT. Enable together with
   * authToken on shared deployments — session ids are unguessable, so an
   * attacker can't subscribe to sessions they don't know.
   */
  sseStrict?: boolean;
}

export class HttpTransport implements AcpTransport {
  private server?: http.Server;
  private messageHandler?: MessageHandler;
  /** SSE subscribers. `sessions === null` means legacy client (receives everything). */
  private sseClients = new Map<http.ServerResponse, { sessions: Set<string> | null; heartbeat?: NodeJS.Timeout }>();
  private pendingHttpResponses = new Map<string | number, http.ServerResponse>();
  private actualPort = 0;
  private isClosed = false;

  constructor(private readonly options: HttpTransportOptions = {}) {}

  public onMessage(handler: MessageHandler): void {
    this.messageHandler = handler;
  }

  /**
   * Extract the session/thread ids a message belongs to, for SSE routing.
   * Returns null when the message carries no session affinity (broadcast).
   */
  private static messageSessions(message: JsonRpcRequest | JsonRpcResponse | JsonRpcNotification): string[] | null {
    const params: any = (message as any).params;
    if (!params || typeof params !== 'object') return null;
    const ids: string[] = [];
    for (const key of ['sessionId', 'threadId', 'turnId']) {
      const v = params[key];
      if (typeof v === 'string' && v.length > 0) ids.push(v);
    }
    // session/update nests the id one level deeper in some payload shapes
    const nested = params.update && typeof params.update === 'object' ? params.update : null;
    if (nested) {
      for (const key of ['sessionId', 'threadId']) {
        const v = nested[key];
        if (typeof v === 'string' && v.length > 0) ids.push(v);
      }
    }
    return ids.length > 0 ? Array.from(new Set(ids)) : null;
  }

  public send(message: JsonRpcRequest | JsonRpcResponse | JsonRpcNotification): void {
    if (this.isClosed) return;

    // 1. If it's a response to an HTTP POST request
    if ('id' in message && message.id !== undefined && !('method' in message)) {
      const res = this.pendingHttpResponses.get(message.id);
      if (res) {
        this.pendingHttpResponses.delete(message.id);
        if (!res.headersSent) {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            ...(this.options.cors !== false ? { 'Access-Control-Allow-Origin': '*' } : {}),
          });
        }
        res.end(JSON.stringify(message));
        return;
      }
    }

    // 2. Notifications / agent-initiated requests go to SSE, but only to
    // subscribers of the relevant session(s). Legacy subscribers (no
    // ?sessionId=) still receive everything for backwards compatibility —
    // unless strict mode is on, in which case session-targeted traffic is
    // subscriber-only (session ids are unguessable; see session id generation).
    const targets = HttpTransport.messageSessions(message);
    const strict = this.isSseStrict();
    const ssePayload = `data: ${JSON.stringify(message)}\n\n`;
    for (const [client, sub] of this.sseClients) {
      try {
        if (targets) {
          if (sub.sessions) {
            if (!targets.some((t) => sub.sessions!.has(t))) continue;
          } else if (strict) {
            continue;
          }
        }
        client.write(ssePayload);
      } catch {
        this.dropSseClient(client);
      }
    }
  }

  private dropSseClient(res: http.ServerResponse): void {
    const sub = this.sseClients.get(res);
    if (sub?.heartbeat) clearInterval(sub.heartbeat);
    this.sseClients.delete(res);
  }

  private getAuthToken(): string | undefined {
    return this.options.authToken ?? process.env.MYAGENT_HTTP_TOKEN ?? undefined;
  }

  private isSseStrict(): boolean {
    return this.options.sseStrict ?? process.env.MYAGENT_SSE_STRICT === 'true';
  }

  private corsOrigin(req: http.IncomingMessage): string {
    if (this.getAuthToken()) {
      // With auth enabled, echo the caller's Origin instead of '*'
      const origin = req.headers.origin;
      if (typeof origin === 'string' && origin.length > 0 && origin.length < 256) {
        return origin;
      }
    }
    return '*';
  }

  private checkAuth(req: http.IncomingMessage, res: http.ServerResponse, url: URL): boolean {
    const token = this.getAuthToken();
    if (!token) return true;
    // /health stays open for load-balancer probes; preflight never carries auth
    if (req.method === 'OPTIONS') return true;
    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) return true;
    const header = req.headers.authorization || '';
    if (header === `Bearer ${token}`) return true;
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized: valid Bearer token required' }));
    return false;
  }

  public async start(): Promise<number> {
    const port = this.options.port ?? 0;
    const host = this.options.host ?? '127.0.0.1';

    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => this.handleHttpRequest(req, res));

      this.server.on('error', (err) => {
        reject(err);
      });

      this.server.listen(port, host, () => {
        const address = this.server?.address();
        if (address && typeof address === 'object') {
          this.actualPort = address.port;
        }
        resolve(this.actualPort);
      });
    });
  }

  public getPort(): number {
    return this.actualPort;
  }

  public async close(): Promise<void> {
    this.isClosed = true;

    for (const [client] of this.sseClients) {
      try {
        client.end();
      } catch {}
      this.dropSseClient(client);
    }

    for (const [, res] of this.pendingHttpResponses) {
      try {
        if (!res.headersSent && !res.writableEnded) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Server closing' }));
        } else {
          try {
            res.end();
          } catch {}
        }
      } catch {}
    }
    this.pendingHttpResponses.clear();

    if (this.server) {
      try {
        this.server.closeAllConnections?.();
        this.server.closeIdleConnections?.();
      } catch {}
      await new Promise<void>((resolve) => {
        this.server?.close(() => resolve());
      });
      this.server = undefined;
    }
  }

  private handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (this.options.cors !== false) {
      res.setHeader('Access-Control-Allow-Origin', this.corsOrigin(req));
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
    }

    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    // Auth gate for everything except /health (dashboard + RPC + SSE)
    if (!this.checkAuth(req, res, url)) {
      return;
    }

    // Dashboard & Telemetry API
    if (handleDashboardHttpRequest(req, res, url)) {
      return;
    }

    // GET /health
    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'ok',
        transport: 'http',
        port: this.actualPort,
        activeSseClients: this.sseClients.size,
      }));
      return;
    }

    // GET /events (Server-Sent Events). Clients SHOULD subscribe with
    // ?sessionId= (repeatable / comma-separated) to receive only their own
    // sessions' updates. Without it the client is legacy and gets everything.
    if (req.method === 'GET' && (url.pathname === '/events' || url.pathname === '/sse')) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      });
      res.write(': connected\n\n');
      const rawSubs = [
        ...url.searchParams.getAll('sessionId'),
        ...url.searchParams.getAll('session_id'),
      ]
        .flatMap((v) => v.split(','))
        .map((v) => v.trim())
        .filter((v) => v.length > 0);
      const sessions = rawSubs.length > 0 ? new Set(rawSubs.slice(0, 100)) : null;
      const heartbeat = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          this.dropSseClient(res);
        }
      }, 25000);
      (heartbeat as any)?.unref?.();
      this.sseClients.set(res, { sessions, heartbeat });

      req.on('close', () => {
        this.dropSseClient(res);
      });
      return;
    }

    // POST /rpc or POST /message
    if (req.method === 'POST' && (url.pathname === '/rpc' || url.pathname === '/message')) {
      let body = '';
      let bodyTooLarge = false;
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        if (bodyTooLarge) return;
        body += chunk;
        if (body.length > 1024 * 1024) {
          bodyTooLarge = true;
          try {
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: { code: ACP_ERROR_CODES.INVALID_REQUEST, message: 'Request body too large (max 1MB)' },
            }));
          } catch {}
          try {
            req.destroy();
          } catch {}
        }
      });

      req.on('end', () => {
        if (bodyTooLarge) return;
        try {
          const parsed = JSON.parse(body);

          // If request has an ID, keep HTTP response open until send(response) is called
          if ('id' in parsed && parsed.id !== undefined) {
            if (this.pendingHttpResponses.has(parsed.id)) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({
                jsonrpc: '2.0',
                id: parsed.id,
                error: { code: ACP_ERROR_CODES.INVALID_REQUEST, message: `Duplicate request id '${String(parsed.id)}' is already in flight` },
              }));
              return;
            }
            this.pendingHttpResponses.set(parsed.id, res);

            // If client aborts before response is sent
            res.on('close', () => {
              if (!res.writableEnded) {
                this.pendingHttpResponses.delete(parsed.id);
              }
            });
          } else {
            // Notification: return 202 Accepted immediately
            res.writeHead(202, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', status: 'accepted' }));
          }

          if (this.messageHandler) {
            this.messageHandler(parsed);
          } else {
            this.pendingHttpResponses.delete(parsed.id);
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              error: { code: ACP_ERROR_CODES.INTERNAL_ERROR, message: 'No message handler registered' },
            }));
          }
        } catch (err: any) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: ACP_ERROR_CODES.PARSE_ERROR, message: `Parse error: ${err.message}` },
          }));
        }
      });
      return;
    }

    // 404 for unknown endpoints
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Endpoint not found. Use POST /rpc or GET /events' }));
  }
}
