import type { DatabaseSync } from 'node:sqlite';

/** A route as stored. Checked by the gateway before it is written. */
export interface StoredRoute {
  path: string;
  /** The app's service in a release. The gateway derives the alias it dials from them. */
  upstream: { release: string; service: string; port: number; network: string };
}

/** An app with its private port and the routes it serves now. */
export interface RoutedApp {
  app: string;
  port: number;
  routes: StoredRoute[];
}

interface RouteRow {
  app: string;
  port: number;
  path: string;
  upstream_release: string;
  upstream_service: string;
  upstream_port: number;
  upstream_network: string;
}

/** Private ports and the routes the gateway serves. Callers run changes in a store transaction. */
export class RoutingRepository {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  portOf(app: string): number | undefined {
    const row = this.#db.prepare('SELECT port FROM app_ports WHERE app = ?').get(app) as
      { port: number } | undefined;
    return row?.port;
  }

  /** Every app that holds a port, ordered by app. */
  listPorts(): { app: string; port: number }[] {
    return this.#db.prepare('SELECT app, port FROM app_ports ORDER BY app').all() as unknown as {
      app: string;
      port: number;
    }[];
  }

  /** Ports held by any app, also outside the current range. */
  usedPorts(): Set<number> {
    const rows = this.#db.prepare('SELECT port FROM app_ports').all() as unknown as {
      port: number;
    }[];
    return new Set(rows.map((row) => row.port));
  }

  /** Gives the app this port, replacing the one it had. The port must be free. */
  setPort(app: string, port: number, time: string): void {
    this.#db
      .prepare(
        `INSERT INTO app_ports (app, port, assigned_at) VALUES (?, ?, ?)
         ON CONFLICT (app) DO UPDATE SET port = excluded.port, assigned_at = excluded.assigned_at`,
      )
      .run(app, port, time);
  }

  /** Frees the app's port and drops its routes. Returns whether the app had a port. */
  deleteApp(app: string): boolean {
    const result = this.#db.prepare('DELETE FROM app_ports WHERE app = ?').run(app);
    return Number(result.changes) > 0;
  }

  /** Replaces the routes of an app, which must have a port. An empty list stops its traffic. */
  setRoutes(app: string, routes: readonly StoredRoute[]): void {
    this.#db.prepare('DELETE FROM gateway_routes WHERE app = ?').run(app);
    const insert = this.#db.prepare(
      `INSERT INTO gateway_routes
         (app, path, upstream_release, upstream_service, upstream_port, upstream_network)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const { path, upstream } of routes) {
      insert.run(app, path, upstream.release, upstream.service, upstream.port, upstream.network);
    }
  }

  /** Every app that serves traffic now, with its routes, ordered by app and path. */
  listRoutedApps(): RoutedApp[] {
    const rows = this.#db
      .prepare(
        `SELECT p.app, p.port, r.path, r.upstream_release, r.upstream_service, r.upstream_port,
                r.upstream_network
         FROM gateway_routes r JOIN app_ports p ON p.app = r.app
         ORDER BY p.app, r.path`,
      )
      .all() as unknown as RouteRow[];
    const apps = new Map<string, RoutedApp>();
    for (const row of rows) {
      let app = apps.get(row.app);
      if (app === undefined) {
        app = { app: row.app, port: row.port, routes: [] };
        apps.set(row.app, app);
      }
      app.routes.push({
        path: row.path,
        upstream: {
          release: row.upstream_release,
          service: row.upstream_service,
          port: row.upstream_port,
          network: row.upstream_network,
        },
      });
    }
    return [...apps.values()];
  }
}
