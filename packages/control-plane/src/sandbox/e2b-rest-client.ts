import type { CorrelationContext } from "../logger";

const DEFAULT_E2B_API_BASE_URL = "https://api.e2b.app";
const DEFAULT_E2B_SANDBOX_DOMAIN = "e2b.app";
const E2B_ENVD_API_PORT = 49983;

export interface E2BRestConfig {
  apiKey: string;
  templateId: string;
  /** Optional platform API base URL override for tests or self-hosted/BYOC deployments. */
  apiBaseUrl?: string;
  /** Optional sandbox public URL domain override. Defaults to e2b.app. */
  sandboxDomain?: string;
  /** Whether created sandboxes should auto-pause when their timeout elapses. */
  autoPause?: boolean;
  /** Whether public sandbox URLs should be accessible without traffic auth. */
  allowPublicTraffic?: boolean;
  /** Whether envd API calls require the envd access token returned by create/connect. */
  secure?: boolean;
}

export interface E2BSandbox {
  templateID: string;
  sandboxID: string;
  alias?: string;
  clientID: string;
  envdVersion: string;
  envdAccessToken?: string | null;
  trafficAccessToken?: string | null;
  domain?: string | null;
}

export interface E2BCreateSandboxParams {
  templateId?: string;
  timeoutSeconds: number;
  envVars: Record<string, string>;
  metadata?: Record<string, string>;
}

export interface E2BSnapshotInfo {
  snapshotID: string;
  names: string[];
}

export interface E2BRunCommandParams {
  sandboxId: string;
  command: string;
  args?: string[];
  envs?: Record<string, string>;
  cwd?: string;
  timeoutMs?: number;
  envdAccessToken?: string | null;
}

export class E2BApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly responseText?: string
  ) {
    super(message);
    this.name = "E2BApiError";
  }
}

export class E2BNotFoundError extends E2BApiError {
  constructor(message: string, responseText?: string) {
    super(404, message, responseText);
    this.name = "E2BNotFoundError";
  }
}

export class E2BRestClient {
  readonly config: Required<Pick<E2BRestConfig, "apiBaseUrl" | "sandboxDomain">> & E2BRestConfig;

  constructor(config: E2BRestConfig) {
    this.config = {
      ...config,
      apiBaseUrl: trimTrailingSlash(config.apiBaseUrl || DEFAULT_E2B_API_BASE_URL),
      sandboxDomain: trimLeadingDot(config.sandboxDomain || DEFAULT_E2B_SANDBOX_DOMAIN),
    };
  }

  async createSandbox(
    params: E2BCreateSandboxParams,
    correlation?: CorrelationContext
  ): Promise<E2BSandbox> {
    const body = {
      templateID: params.templateId || this.config.templateId,
      timeout: params.timeoutSeconds,
      autoPause: this.config.autoPause ?? false,
      secure: this.config.secure ?? false,
      envVars: params.envVars,
      metadata: params.metadata,
      network: {
        allowPublicTraffic: this.config.allowPublicTraffic ?? true,
      },
    };

    return this.platformFetchJson<E2BSandbox>("/sandboxes", {
      method: "POST",
      body: JSON.stringify(body),
      correlation,
      expectedStatuses: [201],
    });
  }

  async connectSandbox(
    sandboxId: string,
    timeoutSeconds: number,
    correlation?: CorrelationContext
  ): Promise<E2BSandbox> {
    return this.platformFetchJson<E2BSandbox>(
      `/sandboxes/${encodeURIComponent(sandboxId)}/connect`,
      {
        method: "POST",
        body: JSON.stringify({ timeout: timeoutSeconds }),
        correlation,
        expectedStatuses: [200, 201],
      }
    );
  }

  async deleteSandbox(sandboxId: string, correlation?: CorrelationContext): Promise<void> {
    await this.platformFetchVoid(`/sandboxes/${encodeURIComponent(sandboxId)}`, {
      method: "DELETE",
      correlation,
      expectedStatuses: [204],
    });
  }

  async createSnapshot(
    sandboxId: string,
    name: string | undefined,
    correlation?: CorrelationContext
  ): Promise<E2BSnapshotInfo> {
    return this.platformFetchJson<E2BSnapshotInfo>(
      `/sandboxes/${encodeURIComponent(sandboxId)}/snapshots`,
      {
        method: "POST",
        body: JSON.stringify(name ? { name } : {}),
        correlation,
        expectedStatuses: [201],
      }
    );
  }

  async runCommandAndWait(
    params: E2BRunCommandParams,
    correlation?: CorrelationContext
  ): Promise<void> {
    const url = this.sandboxApiUrl(params.sandboxId, "/process.Process/Start");
    const headers = new Headers();
    headers.set("Content-Type", "application/connect+json");
    headers.set("Connect-Protocol-Version", "1");
    if (params.timeoutMs !== undefined) {
      headers.set("Connect-Timeout-Ms", String(params.timeoutMs));
    }
    if (params.envdAccessToken) {
      headers.set("Authorization", `Bearer ${params.envdAccessToken}`);
    }
    addCorrelationHeaders(headers, correlation);

    const body = JSON.stringify({
      process: {
        cmd: params.command,
        args: params.args ?? [],
        envs: params.envs ?? {},
        cwd: params.cwd ?? null,
      },
      stdin: false,
      tag: null,
      pty: null,
    });

    const response = await fetch(url, { method: "POST", headers, body });
    if (!response.ok) {
      await throwApiError(response, `E2B command failed for sandbox ${params.sandboxId}`);
    }

    // Drain the server-streaming response. For backgrounded commands this should finish quickly.
    await response.text();
  }

  getPublicUrl(sandboxId: string, port: number): string {
    return `https://${port}-${sandboxId}.${this.config.sandboxDomain}`;
  }

  private sandboxApiUrl(sandboxId: string, path: string): string {
    return `https://${E2B_ENVD_API_PORT}-${sandboxId}.${this.config.sandboxDomain}${path}`;
  }

  private async platformFetchJson<T>(
    path: string,
    options: {
      method: string;
      body?: string;
      correlation?: CorrelationContext;
      expectedStatuses: number[];
    }
  ): Promise<T> {
    const response = await this.platformFetch(path, options);
    return (await response.json()) as T;
  }

  private async platformFetchVoid(
    path: string,
    options: {
      method: string;
      body?: string;
      correlation?: CorrelationContext;
      expectedStatuses: number[];
    }
  ): Promise<void> {
    await this.platformFetch(path, options);
  }

  private async platformFetch(
    path: string,
    options: {
      method: string;
      body?: string;
      correlation?: CorrelationContext;
      expectedStatuses: number[];
    }
  ): Promise<Response> {
    const headers = new Headers();
    headers.set("X-API-Key", this.config.apiKey);
    if (options.body !== undefined) headers.set("Content-Type", "application/json");
    addCorrelationHeaders(headers, options.correlation);

    const response = await fetch(`${this.config.apiBaseUrl}${path}`, {
      method: options.method,
      headers,
      body: options.body,
    });

    if (!options.expectedStatuses.includes(response.status)) {
      await throwApiError(response, `E2B API ${options.method} ${path} failed`);
    }

    return response;
  }
}

export function createE2BRestClient(config: E2BRestConfig): E2BRestClient {
  return new E2BRestClient(config);
}

async function throwApiError(response: Response, fallbackMessage: string): Promise<never> {
  const responseText = await response.text();
  let message = fallbackMessage;
  try {
    const parsed = JSON.parse(responseText) as { message?: unknown; error?: unknown };
    const parsedMessage = typeof parsed.message === "string" ? parsed.message : parsed.error;
    if (typeof parsedMessage === "string" && parsedMessage.trim()) {
      message = parsedMessage.trim();
    }
  } catch {
    if (responseText.trim()) message = responseText.trim();
  }

  if (response.status === 404) {
    throw new E2BNotFoundError(message, responseText);
  }
  throw new E2BApiError(response.status, message, responseText);
}

function addCorrelationHeaders(headers: Headers, correlation?: CorrelationContext): void {
  if (!correlation) return;
  if (correlation.request_id) headers.set("X-Request-ID", correlation.request_id);
  if (correlation.trace_id) headers.set("X-Trace-ID", correlation.trace_id);
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

function trimLeadingDot(value: string): string {
  return value.replace(/^\.+/, "");
}
