import { computeHmacHex, MAX_TUNNEL_PORTS, type SandboxSettings } from "@open-inspect/shared";
import type { SourceControlProviderName } from "../../source-control";
import { buildSessionConfig } from "../sandbox-env";
import {
  DEFAULT_SANDBOX_TIMEOUT_SECONDS,
  SandboxProviderError,
  type CreateSandboxConfig,
  type CreateSandboxResult,
  type RestoreConfig,
  type RestoreResult,
  type SandboxProvider,
  type SandboxProviderCapabilities,
  type SnapshotConfig,
  type SnapshotResult,
  type StopConfig,
  type StopResult,
} from "../provider";
import type { E2BRestClient, E2BSandbox } from "../e2b-rest-client";
import { E2BApiError, E2BNotFoundError } from "../e2b-rest-client";

const CODE_SERVER_PORT = 8080;
const TTYD_PROXY_PORT = 7680;
const ENTRYPOINT_COMMAND_TIMEOUT_MS = 30_000;

export interface E2BProviderConfig {
  scmProvider: SourceControlProviderName;
  gitlabAccessToken?: string;
  /** Secret used for HMAC derivation of code-server passwords. */
  codeServerPasswordSecret: string;
}

export class E2BSandboxProvider implements SandboxProvider {
  readonly name = "e2b";

  readonly capabilities: SandboxProviderCapabilities = {
    supportsSnapshots: true,
    supportsRestore: true,
    supportsWarm: false,
    supportsPersistentResume: false,
    supportsExplicitStop: true,
  };

  constructor(
    private readonly client: E2BRestClient,
    private readonly providerConfig: E2BProviderConfig
  ) {}

  async createSandbox(config: CreateSandboxConfig): Promise<CreateSandboxResult> {
    try {
      const envVars = await this.buildEnvVars(config);
      const sandbox = await this.client.createSandbox(
        {
          timeoutSeconds: config.timeoutSeconds ?? DEFAULT_SANDBOX_TIMEOUT_SECONDS,
          envVars,
          metadata: this.buildMetadata(config),
        },
        config.correlation
      );

      const access = await this.prepareAccess(
        sandbox,
        config.sandboxId,
        config.codeServerEnabled,
        config.sandboxSettings
      );
      await this.launchEntrypoint(sandbox, config.correlation);

      return {
        sandboxId: config.sandboxId,
        providerObjectId: sandbox.sandboxID,
        status: "warming",
        createdAt: Date.now(),
        codeServerUrl: access.codeServerUrl,
        codeServerPassword: access.codeServerPassword,
        ttydUrl: access.ttydUrl,
        tunnelUrls: access.tunnelUrls,
      };
    } catch (error) {
      throw this.classifyError("Failed to create E2B sandbox", error);
    }
  }

  async restoreFromSnapshot(config: RestoreConfig): Promise<RestoreResult> {
    try {
      const envVars = await this.buildEnvVars(config);
      const sandbox = await this.client.createSandbox(
        {
          templateId: config.snapshotImageId,
          timeoutSeconds: config.timeoutSeconds ?? DEFAULT_SANDBOX_TIMEOUT_SECONDS,
          envVars,
          metadata: this.buildMetadata(config),
        },
        config.correlation
      );

      const access = await this.prepareAccess(
        sandbox,
        config.sandboxId,
        config.codeServerEnabled,
        config.sandboxSettings
      );
      await this.launchEntrypoint(sandbox, config.correlation);

      return {
        success: true,
        sandboxId: config.sandboxId,
        providerObjectId: sandbox.sandboxID,
        codeServerUrl: access.codeServerUrl,
        codeServerPassword: access.codeServerPassword,
        ttydUrl: access.ttydUrl,
        tunnelUrls: access.tunnelUrls,
      };
    } catch (error) {
      if (error instanceof SandboxProviderError) throw error;
      throw this.classifyError("Failed to restore E2B sandbox from snapshot", error);
    }
  }

  async takeSnapshot(config: SnapshotConfig): Promise<SnapshotResult> {
    try {
      const snapshot = await this.client.createSnapshot(
        config.providerObjectId,
        buildSnapshotName(config.sessionId),
        config.correlation
      );
      return { success: true, imageId: snapshot.snapshotID };
    } catch (error) {
      if (error instanceof SandboxProviderError) throw error;
      throw this.classifyError("Failed to snapshot E2B sandbox", error);
    }
  }

  async stopSandbox(config: StopConfig): Promise<StopResult> {
    try {
      await this.client.deleteSandbox(config.providerObjectId, config.correlation);
      return { success: true };
    } catch (error) {
      if (error instanceof E2BNotFoundError) return { success: true };
      if (error instanceof SandboxProviderError) throw error;
      throw this.classifyError("Failed to stop E2B sandbox", error);
    }
  }

  private async buildEnvVars(
    config: CreateSandboxConfig | RestoreConfig
  ): Promise<Record<string, string>> {
    const envVars: Record<string, string> = { ...(config.userEnvVars ?? {}) };
    const sessionConfig = buildSessionConfig(config);

    Object.assign(envVars, {
      PYTHONUNBUFFERED: "1",
      SANDBOX_ID: config.sandboxId,
      CONTROL_PLANE_URL: config.controlPlaneUrl,
      SANDBOX_AUTH_TOKEN: config.sandboxAuthToken,
      REPO_OWNER: config.repoOwner,
      REPO_NAME: config.repoName,
      SESSION_CONFIG: JSON.stringify(sessionConfig),
    });

    if (config.codeServerEnabled) {
      envVars.CODE_SERVER_PASSWORD = await this.deriveCodeServerPassword(config.sandboxId);
    }

    if (config.agentSlackNotifyEnabled) {
      envVars.AGENT_SLACK_NOTIFY_ENABLED = "true";
    }

    if (this.providerConfig.scmProvider === "gitlab") {
      envVars.VCS_HOST = "gitlab.com";
      envVars.VCS_CLONE_USERNAME = "oauth2";
      if (this.providerConfig.gitlabAccessToken) {
        envVars.VCS_CLONE_TOKEN = this.providerConfig.gitlabAccessToken;
      }
    }

    return envVars;
  }

  private buildMetadata(config: CreateSandboxConfig | RestoreConfig): Record<string, string> {
    return {
      app: "open-inspect",
      session_id: config.sessionId,
      logical_sandbox_id: config.sandboxId,
      repo: `${config.repoOwner}/${config.repoName}`,
    };
  }

  private async prepareAccess(
    sandbox: E2BSandbox,
    logicalSandboxId: string,
    codeServerEnabled?: boolean,
    sandboxSettings?: SandboxSettings
  ): Promise<{
    codeServerUrl?: string;
    codeServerPassword?: string;
    ttydUrl?: string;
    tunnelUrls?: Record<string, string>;
  }> {
    const tunnelUrls: Record<string, string> = {};
    for (const port of collectExtraTunnelPorts(sandboxSettings)) {
      tunnelUrls[String(port)] = this.client.getPublicUrl(sandbox.sandboxID, port);
    }

    return {
      codeServerUrl: codeServerEnabled
        ? this.client.getPublicUrl(sandbox.sandboxID, CODE_SERVER_PORT)
        : undefined,
      codeServerPassword: codeServerEnabled
        ? await this.deriveCodeServerPassword(logicalSandboxId)
        : undefined,
      ttydUrl: sandboxSettings?.terminalEnabled
        ? this.client.getPublicUrl(sandbox.sandboxID, TTYD_PROXY_PORT)
        : undefined,
      tunnelUrls: Object.keys(tunnelUrls).length > 0 ? tunnelUrls : undefined,
    };
  }

  private async launchEntrypoint(
    sandbox: E2BSandbox,
    correlation?: CreateSandboxConfig["correlation"]
  ): Promise<void> {
    await this.client.runCommandAndWait(
      {
        sandboxId: sandbox.sandboxID,
        command: "bash",
        args: [
          "-lc",
          "cd /workspace && nohup python3 -m sandbox_runtime.entrypoint >> /tmp/open-inspect-entrypoint.log 2>&1 &",
        ],
        timeoutMs: ENTRYPOINT_COMMAND_TIMEOUT_MS,
        envdAccessToken: sandbox.envdAccessToken,
      },
      correlation
    );
  }

  private async deriveCodeServerPassword(sandboxId: string): Promise<string> {
    return computeHmacHex(
      this.providerConfig.codeServerPasswordSecret,
      `open-inspect:e2b:code-server:${sandboxId}`
    );
  }

  private classifyError(message: string, error: unknown): SandboxProviderError {
    if (error instanceof E2BApiError) {
      const errorType = SandboxProviderError.isTransientStatus(error.status)
        ? "transient"
        : "permanent";
      return new SandboxProviderError(`${message}: ${error.message}`, errorType, error);
    }
    if (SandboxProviderError.isTransientNetworkError(error)) {
      return new SandboxProviderError(
        `${message}: ${error instanceof Error ? error.message : String(error)}`,
        "transient",
        error instanceof Error ? error : undefined
      );
    }
    return new SandboxProviderError(
      `${message}: ${error instanceof Error ? error.message : String(error)}`,
      "permanent",
      error instanceof Error ? error : undefined
    );
  }
}

export function createE2BProvider(
  client: E2BRestClient,
  providerConfig: E2BProviderConfig
): E2BSandboxProvider {
  return new E2BSandboxProvider(client, providerConfig);
}

function collectExtraTunnelPorts(settings?: SandboxSettings): number[] {
  const ports: number[] = [];
  for (const port of settings?.tunnelPorts ?? []) {
    if (!Number.isInteger(port) || port <= 0) continue;
    if (port === CODE_SERVER_PORT || port === TTYD_PROXY_PORT) continue;
    if (ports.includes(port)) continue;
    ports.push(port);
    if (ports.length >= MAX_TUNNEL_PORTS) break;
  }
  return ports;
}

function buildSnapshotName(sessionId: string): string {
  return `open-inspect-${sessionId.replace(/[^A-Za-z0-9_-]/g, "-")}`;
}
