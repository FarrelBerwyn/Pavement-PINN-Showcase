import path from "node:path";
import http from "node:http";
import { createApp } from "../app";
import { loadServerConfig, type ServerConfig } from "../config/env";
import { attachFrontendHost } from "../middleware/frontendHost";
import { FileCaseStore } from "../repositories/fileCaseStore";
import { createWorkflowRuntime } from "../services/workflowRuntime";
import { REPO_ROOT } from "./repoRoot";
import { startRecurrenceJob } from "../jobs/recurrenceJob";
import { AccountStore } from "../repositories/accountStore";
import { setRuntimePorts, setRuntimeStore } from "./runtimeIdentity";
import { resolveSessionSecret } from "../auth/sessionTokens";
import { acquireFileStoreGuard } from "./fileStoreGuard";
import { jsonErrorHandler } from "../http/errorHandler";

export interface StartOptions {
  /** Port that owns the runtime (default: config.port). */
  port?: number;
  /** Extra ports answered by this same process: same app, store, sessions and HMR. */
  aliasPorts?: number[];
  config?: ServerConfig;
}

export interface StartedServer {
  ports: number[];
  storeLocation: string;
  close: () => Promise<void>;
}

const listen = (server: http.Server, port: number, host: string) =>
  new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(port, host, () => {
      server.off("error", onError);
      resolve();
    });
  });

/**
 * One PAVEMENT-PINN runtime: one Express app, one workflow store, one session signer and
 * (in development) one Vite instance. Alias ports are extra HTTP listeners on the same app;
 * their websocket upgrades are handed to the primary server, where Vite's HMR listens.
 * Throws (EADDRINUSE etc.) before anything is served if a port cannot be bound.
 */
export async function startServer(options: StartOptions = {}): Promise<StartedServer> {
  const config = options.config ?? loadServerConfig();
  const port = options.port ?? config.port;
  const aliases = [...new Set(options.aliasPorts ?? [])].filter((p) => p !== port);
  const guard = acquireFileStoreGuard(config.dataDir);
  const servers: http.Server[] = [];
  let stopFrontend: () => Promise<void> = async () => undefined;
  try {
    const store = new FileCaseStore(config.dataDir);
    const workflow = createWorkflowRuntime({
      store,
      storeKind: "file",
      storeLocation: store.location,
      // Kept in the data directory when SESSION_SECRET is unset, so a restart keeps everyone signed in.
      sessionSecret: resolveSessionSecret(config.sessionSecret, path.dirname(store.location)),
      sessionMaxAgeSeconds: config.sessionMaxAgeSeconds,
      revocationFile: path.join(path.dirname(store.location), "revoked-sessions.json"),
      demoAuthEnabled: config.demoAuthEnabled,
      // Real data only: no sample reports or sample workspaces are loaded into the product.
      seed: false,
      accounts: new AccountStore(path.join(config.dataDir, "accounts.json")),
      cvDir: path.join(config.dataDir, "cv-analyses"),
      workspaceDir: path.join(config.dataDir, "workspaces")
    });
    await workflow.ready;
    const app = createApp({ workflow });
    const primary = http.createServer(app);
    // Vite middleware or static serving (must come after the API routes); HMR rides on `primary`.
    stopFrontend = await attachFrontendHost(app, config, primary);
    // Same handler again after the frontend host, so its errors are not answered with a stack trace.
    app.use(jsonErrorHandler);

    servers.push(primary);
    await listen(primary, port, config.host);
    for (const alias of aliases) {
      const server = http.createServer(app);
      server.on("upgrade", (req, socket, head) => primary.emit("upgrade", req, socket, head));
      await listen(server, alias, config.host);
      servers.push(server);
    }
    setRuntimePorts(port, aliases);
    // SPEC M2.2: daily recurrence metric for the evidence page (measurements/recurrence.json).
    if (!process.env.NODE_TEST_CONTEXT) startRecurrenceJob(workflow.service, path.join(REPO_ROOT, "measurements", "recurrence.json"));
    setRuntimeStore("file", store.location, Boolean(config.sessionSecret));
    let closed = false;
    return {
      ports: [port, ...aliases],
      storeLocation: store.location,
      close: async () => {
        if (closed) return;
        closed = true;
        try {
          // Vite's watcher would otherwise keep the process alive after the ports are closed.
          await stopFrontend().catch(() => undefined);
          await Promise.all(servers.map((s) => new Promise((r) => { s.closeAllConnections?.(); s.close(() => r(null)); })));
        } finally {
          guard.release();
        }
      }
    };
  } catch (error) {
    await stopFrontend().catch(() => undefined);
    await Promise.all(servers.map((s) => new Promise((r) => { s.closeAllConnections?.(); s.close(() => r(null)); })));
    guard.release();
    throw error;
  }
}
