/**
 * Settings-panel routes — the read-only HTTP surface behind the visual
 * settings page (DESIGN.md §2 "settings status endpoint").
 *
 * Two endpoints, both host-side and secret-free:
 *   - `GET /plugins/wechat-channel/status` reports the channel's live
 *     connection state (running, server id, retry count, last error), so the
 *     page can watch it through park/retry progress.
 *   - `GET /plugins/wechat-channel/search?q=…&kind=contacts|groups` serves a
 *     wxid / group-id picker for the allowlist fields; it reads the locally
 *     synced profile (names only) and never touches message content.
 *
 * Both routes live outside the activation loop: they exist while the channel is
 * parked so the page can say why. Registration is fail-soft — a name collision
 * or a closed server must never block channel startup — and each returns the
 * route's own disposer.
 */

// ---------------------------------------------------------------------------
// Status route
// ---------------------------------------------------------------------------

/**
 * Minimal structural view of the host web server (`ctx.webServer`). The handler
 * owns the whole response lifecycle (no framework), mirroring
 * `dsh-host-webserver`.
 */
export interface HostWebServerLike {
  register(route: {
    readonly kind: 'exact' | 'prefix';
    readonly path: string;
    readonly handler: (
      req: { readonly method?: string; readonly url?: string },
      res: {
        writeHead(status: number, headers: Record<string, string>): unknown;
        end(body?: string): unknown;
      },
    ) => void | Promise<void>;
  }): () => void;
}

/** JSON payload served by the settings status endpoint (no secrets). */
export interface WechatStatusReport {
  readonly service: 'wechat-channel';
  readonly running: boolean;
  readonly attempts: number;
  readonly serverId?: string;
  readonly error?: string;
  readonly endpoint?: string;
  readonly accountId?: string;
  readonly checkedAt: string;
}

export function wechatStatusReport(
  state: {
    readonly running: boolean;
    readonly attempts: number;
    readonly serverId?: string;
    readonly error?: string;
  },
  view: {
    readonly native?: {
      readonly endpoint?: string;
      readonly accountId?: string;
      /** Accepted so callers can pass a full config view; never surfaced. */
      readonly tokenCredentialRef?: string;
    };
  },
): WechatStatusReport {
  return {
    service: 'wechat-channel',
    running: state.running,
    attempts: state.attempts,
    ...(state.serverId === undefined ? {} : { serverId: state.serverId }),
    ...(state.error === undefined ? {} : { error: state.error }),
    ...(view.native?.endpoint === undefined ? {} : { endpoint: view.native.endpoint }),
    ...(view.native?.accountId === undefined ? {} : { accountId: view.native.accountId }),
    checkedAt: new Date().toISOString(),
  };
}

/**
 * Register `GET /plugins/wechat-channel/status`. The state is read at request
 * time, so the page sees the live retry counter rather than a snapshot.
 */
export function bindStatusRoute(
  webServer: HostWebServerLike,
  readState: () => {
    readonly running: boolean;
    readonly attempts: number;
    readonly serverId?: string;
    readonly error?: string;
  },
  view: { readonly native?: { readonly endpoint?: string; readonly accountId?: string } },
): (() => void) | undefined {
  try {
    return webServer.register({
      kind: 'exact',
      path: '/plugins/wechat-channel/status',
      handler: (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Length': '0' });
          res.end();
          return;
        }
        const body = JSON.stringify(wechatStatusReport(readState(), view));
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Length': String(Buffer.byteLength(body)),
        });
        res.end(req.method === 'HEAD' ? undefined : body);
      },
    });
  } catch {
    // A name collision or a closed server must not block channel startup.
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Directory search (wxid / group pickers)
// ---------------------------------------------------------------------------

export type DirectoryKind = 'contacts' | 'groups' | 'both';

export interface DirectorySearchResults {
  readonly contacts: ReadonlyArray<{ readonly id: string; readonly name: string; readonly alias?: string }>;
  readonly groups: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}

/** Structural native client subset the directory search needs. */
export interface DirectoryClientLike {
  contacts(
    accountId: string,
    options?: { limit?: number; cursor?: string },
    signal?: AbortSignal,
  ): Promise<any>;
  threads(accountId: string, options?: { limit?: number; cursor?: string }): Promise<any>;
}

const DIRECTORY_PAGE_LIMIT = 200;
const DIRECTORY_MAX_PAGES = 3;
const DIRECTORY_MAX_MATCHES = 8;
/** Upper bound for the picker query, in characters. */
export const DIRECTORY_QUERY_MAX = 64;

const matchesNeedle = (fields: ReadonlyArray<unknown>, needle: string): boolean =>
  fields.some((field) => typeof field === 'string' && field.toLowerCase().includes(needle));

/**
 * Build the directory search behind `GET /plugins/wechat-channel/search`.
 * Reads the locally synced profile (contacts + chat threads) through the
 * daemon; never mutates anything and never touches message content.
 */
export function createDirectorySearch(
  client: DirectoryClientLike,
  accountId: string,
): (query: string, kind: DirectoryKind) => Promise<DirectorySearchResults> {
  return async (query: string, kind: DirectoryKind): Promise<DirectorySearchResults> => {
    const needle = query.trim().toLowerCase();
    if (needle.length === 0) return { contacts: [], groups: [] };
    const contacts: Array<{ id: string; name: string; alias?: string }> = [];
    const groups: Array<{ id: string; name: string }> = [];

    if (kind !== 'groups') {
      let cursor: string | undefined;
      for (let page = 0; page < DIRECTORY_MAX_PAGES && contacts.length < DIRECTORY_MAX_MATCHES; page += 1) {
        const result: any = await client.contacts(
          accountId,
          { limit: DIRECTORY_PAGE_LIMIT, ...(cursor === undefined ? {} : { cursor }) },
        );
        for (const contact of result?.items ?? []) {
          if (contacts.length >= DIRECTORY_MAX_MATCHES) break;
          if (
            matchesNeedle(
              [contact?.username, contact?.alias, contact?.remark, contact?.nickname, contact?.displayName],
              needle,
            )
          ) {
            contacts.push({
              id: String(contact.username),
              name: String(contact.displayName ?? contact.nickname ?? contact.username),
              ...(typeof contact.alias === 'string' && contact.alias.length > 0 ? { alias: contact.alias } : {}),
            });
          }
        }
        const next: unknown = result?.nextCursor;
        cursor = typeof next === 'string' && next.length > 0 ? next : undefined;
        if (cursor === undefined) break;
      }
    }

    if (kind !== 'contacts') {
      let cursor: string | undefined;
      for (let page = 0; page < DIRECTORY_MAX_PAGES && groups.length < DIRECTORY_MAX_MATCHES; page += 1) {
        const result: any = await client.threads(
          accountId,
          { limit: DIRECTORY_PAGE_LIMIT, ...(cursor === undefined ? {} : { cursor }) },
        );
        for (const thread of result?.items ?? []) {
          if (groups.length >= DIRECTORY_MAX_MATCHES) break;
          if (thread?.kind !== 'group') continue;
          if (matchesNeedle([thread?.id, thread?.displayName], needle)) {
            groups.push({ id: String(thread.id), name: String(thread.displayName ?? thread.id) });
          }
        }
        const next: unknown = result?.nextCursor;
        cursor = typeof next === 'string' && next.length > 0 ? next : undefined;
        if (cursor === undefined) break;
      }
    }

    return { contacts, groups };
  };
}

/**
 * Register `GET /plugins/wechat-channel/search?q=<keyword>&kind=contacts|groups`
 * so the settings page can offer a search-and-pick helper for the wxid / group
 * id fields. Same trust level as the status route: host-side, no secrets.
 */
export function bindSearchRoute(
  webServer: HostWebServerLike,
  search: (query: string, kind: DirectoryKind) => Promise<DirectorySearchResults>,
): (() => void) | undefined {
  try {
    return webServer.register({
      kind: 'exact',
      path: '/plugins/wechat-channel/search',
      handler: (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Length': '0' });
          res.end();
          return;
        }
        let url: URL;
        try {
          url = new URL(req.url ?? '/', 'http://localhost');
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'invalid request url' }));
          return;
        }
        const query = (url.searchParams.get('q') ?? '').trim();
        const kindParam = url.searchParams.get('kind') ?? 'both';
        const kind: DirectoryKind = kindParam === 'contacts' || kindParam === 'groups' ? kindParam : 'both';
        if (query.length === 0 || query.length > DIRECTORY_QUERY_MAX) {
          const body = JSON.stringify({
            error: `query parameter q is required (1..${DIRECTORY_QUERY_MAX} chars)`,
          });
          res.writeHead(400, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': String(Buffer.byteLength(body)),
          });
          res.end(body);
          return;
        }
        Promise.resolve()
          .then(() => search(query, kind))
          .then(
            (results) => {
              const body = JSON.stringify(results);
              res.writeHead(200, {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-store',
                'Content-Length': String(Buffer.byteLength(body)),
              });
              res.end(req.method === 'HEAD' ? undefined : body);
            },
            (error: unknown) => {
              const message = error instanceof Error ? error.message : String(error);
              const status = (error as { statusCode?: number } | undefined)?.statusCode === 503 ? 503 : 502;
              const body = JSON.stringify({ error: message });
              res.writeHead(status, {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-store',
                'Content-Length': String(Buffer.byteLength(body)),
              });
              res.end(body);
            },
          );
      },
    });
  } catch {
    // A name collision or a closed server must not block channel startup.
    return undefined;
  }
}