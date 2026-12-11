import { type InkboxProvisioner } from "@open-instinct/inkbox";
import { type ComposioPlatform } from "./composio.js";
import { type Logger } from "./logger.js";
import { type UserRecord, type UserStore } from "./store.js";
import type { GatewayTemplate } from "./templates.js";
export declare const DEFAULT_MARITIME_BASE_URL = "https://api.maritime.sh";
export declare const DEFAULT_IDLE_TTL_SECONDS = 900;
/**
 * The port Maritime injects as $PORT for framework "custom" (port 8080 is taken
 * inside the VM). The create body sends the same value as `exposedPort` and as an
 * explicit PORT env var, so the recorded port always equals the bound port.
 * packages/cli/src/maritime.ts carries the same constant for `instinct deploy`.
 */
export declare const MARITIME_AGENT_PORT = 18789;
/** Matches deploy/.env.example and core's DEFAULT_TOOLKITS. Linear is Composio-managed; custom_oxygen is the gateway's DCR toolkit. */
export declare const DEFAULT_COMPOSIO_TOOLKITS = "gmail,googlecalendar,googlecontacts,linear,apollo,custom_oxygen";
/** A model id Maritime's metered OpenAI-compatible proxy serves. Override with INSTINCT_MARITIME_MODEL. */
export declare const DEFAULT_MARITIME_LLM_MODEL = "gpt-5.4";
/** Default model for agents that do not use Maritime's metered LLM. */
export declare const DEFAULT_MODEL = "xiaomi-token-plan-sgp/mimo-v2.6-pro";
/**
 * The handle to fall back to when Inkbox refuses every candidate for the requested one. Mirrors
 * `suffixHandle` in the platform's claim-machine function (base + the first 6 characters of the
 * user id with anything outside `[a-z0-9-]` dropped), so both sides of a handle collision converge
 * on the same name instead of inventing a new one.
 */
export declare function durableHandle(base: string, userId: string): string;
export interface ProvisionInput {
    name: string;
    phone: string;
    email?: string;
    handle: string;
    /** Company brain from signup: canonical owner/repo (already normalized by validate). */
    brainRepo?: string;
    /** Private-repo token from signup (already normalized by validate). */
    brainToken?: string;
}
export interface MaritimeProvisionOptions {
    apiKey: string;
    baseUrl?: string;
    /** Docker image built from deploy/Dockerfile.agent. */
    agentImage: string;
    /** Extra env vars for every agent (model keys, feature flags). Keys that look like secrets are marked secret. */
    extraEnv?: Record<string, string>;
    idleTtlSeconds?: number;
    /** Ask Maritime to inject its metered LLM credentials and point INSTINCT_MODEL at them. */
    useMaritimeLlm?: boolean;
    /** Model id behind `openai-compatible/`. Default DEFAULT_MARITIME_LLM_MODEL. */
    maritimeModel?: string;
    /** Token Plan API key for Xiaomi MiMo (token-plan-sgp region). */
    mimoApiKey?: string;
    /**
     * A narrow `scopes:["computers"]` API key handed to agents as their own
     * MARITIME_API_KEY, so the fleet key never reaches an agent. Absent means
     * agents run without a hosted computer (the in-VM desktop still works).
     */
    computersKey?: string;
    /** Give each VM a Linux desktop (4 GiB, 2 vCPU). Default true when no template sets hardware. Templates control their own `hardware.desktop`. */
    desktop?: boolean;
}
/** Stripe Link Agent Wallet credentials handed to every agent so it can pay for things. */
export interface LinkPassthrough {
    clientId: string;
    clientSecret?: string;
    stripePublishableKey?: string;
}
export interface ProvisionDeps {
    inkbox: InkboxProvisioner;
    maritime: MaritimeProvisionOptions;
    /** Public base URL of this gateway, used for the webhook subscription and OAuth redirects. */
    publicUrl: string;
    inkboxBaseUrl?: string;
    store: UserStore;
    anthropicApiKey?: string;
    composioApiKey?: string;
    /** Comma-separated Composio toolkit slugs. Only sent with composioApiKey. Default DEFAULT_COMPOSIO_TOOLKITS. */
    composioToolkits?: string;
    /** Built executor toolkit client. Its presence marks the executor as configured (per-user connected accounts, toolkit filtering). */
    composio?: ComposioPlatform;
    /** Fleet-wide GitHub token: fallback for brain pushes when the person supplied none. */
    githubToken?: string;
    link?: LinkPassthrough;
    /** Deploy template from the registry. Persona/instructions ride as env seeds; skills are pushed to /data/skills. */
    template?: GatewayTemplate;
    fetchImpl?: typeof fetch;
    logger?: Logger;
    /** Resume a record the server already created. Otherwise the record is found by handle or created. */
    userId?: string;
}
/** What agentEnvFor and maritimeCreateBody need from the deps. */
export type AgentEnvDeps = Pick<ProvisionDeps, "anthropicApiKey" | "composioApiKey" | "composioToolkits" | "composio" | "maritime" | "link" | "inkboxBaseUrl" | "template" | "githubToken"> & {
    publicUrl?: string;
};
/**
 * The effective Composio toolkit list for one provision: the template's list
 * wins over the fleet default (the same rule applyTemplateEnv applies later).
 */
export declare function effectiveToolkits(deps: Pick<AgentEnvDeps, "composioToolkits" | "template">): string;
/** True when the effective toolkit list asks for the executor (and therefore needs a connected account). */
export declare function executorRequested(deps: Pick<AgentEnvDeps, "composioToolkits" | "template">): boolean;
export interface EnvVarInput {
    key: string;
    value: string;
    isSecret: boolean;
}
export declare function newUserId(): string;
export declare function webhookUrlFor(publicUrl: string, userId: string): string;
/** Where Link sends the browser after the owner approves the wallet connection. */
/**
 * One redirect URI for every agent behind this gateway, so the operator registers a single URI
 * with Stripe. The agent prefixes the OAuth state with its handle and the gateway routes on it;
 * the per-user path `/oauth/link/callback/<userId>` still works for older agents.
 */
export declare function linkRedirectUriFor(publicUrl: string, _userId?: string): string;
/** The persona Maritime shows in its dashboard. The agent's real prompt is built in core. */
export declare function personaFor(input: {
    name: string;
    handle: string;
}): string;
export declare function agentEnvFor(user: UserRecord, deps: AgentEnvDeps): EnvVarInput[];
export declare function maritimeCreateBody(user: UserRecord, deps: AgentEnvDeps): Record<string, unknown>;
export declare class MaritimeApiError extends Error {
    readonly status: number;
    readonly detail: string;
    constructor(status: number, detail: string);
}
/** The Maritime facts a request needs: auth options plus the injected fetch. */
export type MaritimeRequestDeps = Pick<ProvisionDeps, "maritime" | "fetchImpl">;
/**
 * Maritime agent states in which file writes (and /chat) are rejected with a
 * 409 — the VM is still building or bouncing. Shared with the webhook relay,
 * which holds messages in the durable inbox for the same window.
 */
export declare const AGENT_NOT_READY: Set<string>;
/**
 * Block until the agent accepts file writes: start it when it is stopped or
 * sleeping, poll while it is deploying. Returns false when it never became
 * writable within `timeoutMs` — every write past that point would be rejected
 * and counted as skipped, so callers fail fast instead of burning the push.
 * An unreadable status counts as writable: a transient API hiccup must not
 * stall a push (same rule the relay applies to /chat).
 */
export declare function waitForAgentWritable(deps: MaritimeRequestDeps, agentId: string, log?: Logger, timeoutMs?: number, pollMs?: number): Promise<boolean>;
export type AgentFileWrite = (path: string, content: string) => Promise<void>;
export interface AgentFileWriterOptions {
    /** Total budget for waiting out deploy windows across the whole push. Default 5 min. */
    readyTimeoutMs?: number;
    /** Status poll interval while waiting. Default 3 s. */
    readyPollMs?: number;
}
/**
 * A `files/write` client for one agent that survives Maritime's deploy window.
 * A 409 ("Agent is deploying" / "Agent is stopped") waits for the agent to
 * become writable, then retries with backoff. The wait shares one budget for
 * the whole push: once it is exhausted the writer marks itself blocked and
 * rejects immediately, so a stuck agent fails fast instead of re-waiting the
 * timeout for every one of the ~160 brain files.
 */
export declare function agentFileWriter(deps: MaritimeRequestDeps, agentId: string, log?: Logger, opts?: AgentFileWriterOptions): AgentFileWrite;
interface MaritimeAgentJson {
    id?: string;
    projectId?: string | null;
    externalId?: string | null;
}
export declare function maritimeRequest(deps: MaritimeRequestDeps, method: string, path: string, body?: unknown): Promise<unknown>;
export declare function createMaritimeAgent(user: UserRecord, deps: ProvisionDeps): Promise<MaritimeAgentJson>;
/**
 * Find or create one shared Maritime agent per template. Anonymous callers all
 * talk to the same agent; conversation isolation comes from Maritime's
 * `conversation_id` on each /chat, not from separate agents. This keeps the
 * operator's bill to one VM per template instead of one per anonymous phone.
 */
export interface TemplateAgentInput {
    templateId: string;
}
export interface TemplateAgentResult {
    maritimeAgentId: string;
}
export declare function findOrCreateTemplateAgent(input: TemplateAgentInput, deps: Pick<ProvisionDeps, "maritime" | "fetchImpl" | "logger"> & {
    template: GatewayTemplate;
}): Promise<TemplateAgentResult>;
/**
 * Recompute an agent's env and push only the keys that differ from what
 * Maritime already has. Secrets are never compared against Maritime's masked
 * value (****xxxx) — a stored secret always overwrites, so a rotated key
 * reaches the agent. A ready agent's toolkit list, template env and model can
 * all change after first provision (a new toolkit ships, the operator edits a
 * template); without this, the agent stays frozen on its original env forever.
 *
 * Pushing to Maritime's env store is only half the job: a running or sleeping
 * container does NOT pick store changes up (hot `reload-env` never reaches the
 * orchestrator process, `restart` does not restart the container, and a
 * reload-triggered rebuild re-applies the CREATE-time payload, which for older
 * agents predates later vars). The only reliable application is a fresh
 * container cycle: stop → start deploys from the current store, and sleep
 * checkpoints after that capture the new env so subsequent wakes keep it.
 * Every sync therefore ends with that cycle — secrets always re-push anyway,
 * so gating the bounce on "something changed" would never skip it in practice.
 * Callers are reconnects, the admin reprovision endpoint and the per-person
 * OAuth callback: all rare, all wanting a live agent on current env.
 */
export declare function syncAgentEnv(user: UserRecord, deps: AgentEnvDeps & Pick<ProvisionDeps, "maritime"> & Pick<ProvisionDeps, "fetchImpl" | "logger">): Promise<{
    synced: number;
    total: number;
    refreshed: boolean;
}>;
/**
 * Ensure this owner has an active Composio connected account carrying their own
 * Postiz BYOK key: reuse a live account, replace a stale id, mint when it never
 * existed (the saved key predates account minting). Used by provisioning, the
 * admin reprovision endpoint and ready-agent reconnects. Never throws — a
 * Composio hiccup is logged so the next heal can retry.
 */
export declare function healPostizAccount(user: UserRecord, deps: Pick<ProvisionDeps, "composio">, store: UserStore, log?: Logger): Promise<UserRecord>;
/**
 * Promote a completed Oxygen OAuth dance even when the browser callback never
 * arrived (Composio can fail its final redirect with "Invalid or expired state"
 * while the account is already ACTIVE). Reuses a live account, drops a stale
 * id, and promotes the pending account the connect page recorded once Composio
 * reports it ACTIVE, owned by this person's handle, for custom_oxygen. Never
 * throws — a Composio hiccup is logged so the next heal can retry.
 */
export declare function healOxygenAccount(user: UserRecord, deps: Pick<ProvisionDeps, "composio">, store: UserStore, log?: Logger): Promise<UserRecord>;
/**
 * Provision one person end to end. Completed steps are recorded before moving
 * on, so retries reuse the resources already saved for this person.
 */
export declare function provisionUser(input: ProvisionInput, deps: ProvisionDeps): Promise<UserRecord>;
export {};
//# sourceMappingURL=provision.d.ts.map