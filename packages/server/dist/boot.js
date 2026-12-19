/**
 * Wire one agent process from env + state. This is the only place that decides
 * which optional pieces exist (Inkbox, computer, apps, network) based on what is
 * configured. Everything it builds is returned so main.ts, the smoke test and
 * embedders can drive it the same way.
 */
import { resolve, join } from "node:path";
import { execSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { AgentRuntime, A2AStore, ApprovalStore, AuditLog, ContactStore, MemoryStore, PolicyEngine, Scheduler, StateDir, ToolRegistry, coreTools, ensurePersona, loadConfig, ownerClaimStatus, readAgentsInstructions, readPersona, syncInstructions, loadPolicy, resolveDataDir, resolveModel, } from "@open-instinct/core";
import { CALL_ORIGINATIONS, InkboxA2A, InkboxChannel, InkboxInboundHydrator, InkboxProvisioner, handleCallEnded, messagingTools, sendFileTool, voiceInstructions } from "@open-instinct/inkbox";
import { computerGuidance, detectComputer } from "@open-instinct/computer";
import { ComposioApps, DEFAULT_TOOLKITS, OPENAI_COMPLETIONS_TOOL_LIMIT, appsGuidance, appsTools, composioModeFor } from "@open-instinct/apps";
import { ampleTools } from "@open-instinct/ample";
import { AtomicMailBackend, atomicMailGuidance } from "@open-instinct/atomicmail";
import { contextTools } from "@open-instinct/context";
import { networkTools } from "@open-instinct/network";
import { ChatAwareOutbox, ConsoleOutbox } from "./console-outbox.js";
import { fileTools, resolveInsideWorkspace } from "./file-tools.js";
import { describeDataPart, promptExtraFor } from "./hooks.js";
import { appsNotConfiguredTool, setupSummaryFor } from "./setup-summary.js";
import { createScheduleSync } from "./maritime-schedules.js";
import { loadPaymentsModule, paymentsEnv } from "./payments.js";
import { createSkillCatalog, formatSkillsIndex, loadSkillTool, ownerSkillsDir, resolveSkillsDir, skillsFor } from "./skills.js";
import { makeAdapters, agentrunTool, WorkflowStore, runWorkflowWithRecovery, sopArchitectTool, sopCheckRequiredToolsTool, sopResearchToolAlternativesTool, sopProactiveNudgeTool, sopVisualizeRoleMapTool, sopOptimizeTool, platformApproveTool, platformOverrideTool, workflowTraceTool, pipelineStatusTool, pipelinePrefsTool, pipelinePresetTool, pipelineScheduleTool, nudgeGateTool, icmToDslTool, PipelineStore, readPipelinePrefs, Scratchpad, initTelemetry, shutdownTelemetry, evaluateCondition, listSOPs, parseSOP, sopSlug, registerLoopTool, sopCheckpointTool, sopBatchTool, sopFallbackTool } from "@open-instinct/agentrun";
/** How often the skill folders are re-read; an owner-installed skill shows up within this. */
const SKILLS_REFRESH_MS = 30_000;
export const DEFAULT_MARITIME_MCP_URL = "https://mcp.maritime.sh";
export async function boot(env, opts = {}) {
    const log = opts.logger ?? ((m) => console.log(`[instinct] ${m}`));
    const startedAt = Date.now();
    const state = new StateDir(resolveDataDir(env));
    state.ensure();
    const config = loadConfig(state, env);
    if (config.owner.claimOnFirstContact && config.owner.phones.length === 0) {
        const claim = ownerClaimStatus(config);
        log(claim.enabled
            ? `owner claim open: the first 1:1 iMessage/SMS carrying the one-time code becomes the owner${config.owner.claimExpiresAt ? ` (until ${config.owner.claimExpiresAt})` : ""}`
            : `WARNING: owner claim is disabled: ${claim.reason}. Nobody can claim this agent until a valid code is set`);
    }
    // PERSONA.md is the owner's file; INSTINCT_PERSONA seeds it on first boot only.
    if (ensurePersona(state, env.INSTINCT_PERSONA))
        log(`wrote ${state.path("PERSONA.md")}${env.INSTINCT_PERSONA?.trim() ? " from INSTINCT_PERSONA" : " (default persona)"}`);
    // AGENTS.md is the owner's standing-instructions file. INSTINCT_INSTRUCTIONS seeds it, and a changed seed
    // replaces it as long as the owner never edited the file; an edited file is theirs.
    const instructions = syncInstructions(state, env.INSTINCT_INSTRUCTIONS);
    if (instructions === "created" || instructions === "updated")
        log(`${instructions} ${state.path("AGENTS.md")} from INSTINCT_INSTRUCTIONS`);
    // Maritime env store may carry keys that were pushed after this container was
    // created (e.g. BRAIN_REPO / GITHUB_TOKEN saved on the connect page). The
    // gateway pushes them to Maritime's store and bounces the container, but a
    // stop→start on an existing container does not re-apply store env — only a
    // fresh create does. Since we can't force a recreate from inside the agent,
    // fetch the current env from Maritime and merge any missing keys so the
    // brain repo and token land on disk even for containers provisioned before
    // the credentials existed.
    if (env.INKBOX_AGENT_ID && env.MARITIME_API_KEY) {
        try {
            const maritimeBase = env.MARITIME_API_URL ?? "https://api.maritime.sh";
            const agentRes = await fetch(`${maritimeBase}/api/agents?externalId=${encodeURIComponent(env.INKBOX_AGENT_ID)}`, { headers: { Authorization: `Bearer ${env.MARITIME_API_KEY}`, Accept: "application/json" } });
            if (agentRes.ok) {
                const agents = (await agentRes.json());
                const agent = agents?.[0];
                if (agent?.id) {
                    const envRes = await fetch(`${maritimeBase}/api/agents/${encodeURIComponent(agent.id)}/env`, { headers: { Authorization: `Bearer ${env.MARITIME_API_KEY}`, Accept: "application/json" } });
                    if (envRes.ok) {
                        const rows = (await envRes.json());
                        let merged = 0;
                        for (const row of rows) {
                            if (!row.key)
                                continue;
                            if (!(row.key in process.env)) {
                                process.env[row.key] = row.value ?? "";
                                merged += 1;
                            }
                        }
                        if (merged > 0)
                            log(`maritime env store merged ${merged} missing key(s) into process.env`);
                    }
                }
            }
        }
        catch (err) {
            log(`maritime env merge skipped: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    // Git/GitHub setup for company brain version control.
    // If BRAIN_REPO is set, ensure /data/brain is a git clone so the agent can
    // pull updates and push changes back via bash (git add/commit/push).
    if (env.BRAIN_REPO && env.GITHUB_TOKEN) {
        try {
            const brainDir = state.path("brain");
            const gitDir = state.path("brain", ".git");
            const repoUrl = `https://x-access-token:${env.GITHUB_TOKEN}@github.com/${env.BRAIN_REPO}.git`;
            // Write a credential helper so git commands in bash can authenticate.
            const credHelper = state.path(".git-credential-helper");
            const { writeFileSync, chmodSync } = await import("node:fs");
            writeFileSync(credHelper, `#!/bin/sh\nif [ "$1" = "get" ]; then\n  echo "username=x-access-token"\n  echo "password=${env.GITHUB_TOKEN}"\nfi\n`, { mode: 0o755 });
            chmodSync(credHelper, 0o755);
            // Configure git identity and credential helper globally.
            execSync("git config --global user.name \"Instinct Agent\"", { stdio: "ignore" });
            execSync("git config --global user.email \"agent@instinct.local\"", { stdio: "ignore" });
            execSync(`git config --global credential.helper "${credHelper}"`, { stdio: "ignore" });
            if (!existsSync(gitDir)) {
                // Clone into /data/brain (must not exist or be empty).
                const { mkdirSync, readdirSync } = await import("node:fs");
                if (!existsSync(brainDir))
                    mkdirSync(brainDir, { recursive: true });
                const contents = readdirSync(brainDir);
                if (contents.length === 0 || (contents.length === 1 && contents[0] === ".git")) {
                    execSync(`git clone ${repoUrl} ${brainDir}`, { stdio: "pipe", timeout: 60000 });
                    log(`git: cloned ${env.BRAIN_REPO} into ${brainDir}`);
                }
                else {
                    // Directory has files but no .git — init and set remote.
                    execSync("git init", { cwd: brainDir, stdio: "ignore" });
                    execSync(`git remote add origin ${repoUrl}`, { cwd: brainDir, stdio: "ignore" });
                    execSync("git fetch origin", { cwd: brainDir, stdio: "pipe", timeout: 60000 });
                    execSync("git reset --hard origin/HEAD", { cwd: brainDir, stdio: "ignore" });
                    log(`git: initialized repo in ${brainDir} from ${env.BRAIN_REPO}`);
                }
            }
            else {
                // Already a git repo — pull latest.
                try {
                    execSync("git pull --ff-only", { cwd: brainDir, stdio: "pipe", timeout: 60000 });
                    log(`git: pulled latest for ${env.BRAIN_REPO}`);
                }
                catch (pullErr) {
                    log(`git: pull failed (may have local changes): ${pullErr instanceof Error ? pullErr.message : String(pullErr)}`);
                }
            }
        }
        catch (err) {
            log(`git: setup failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    else if (env.BRAIN_REPO) {
        log(`git: BRAIN_REPO set but no GITHUB_TOKEN; skipping git setup (read-only mirror via gateway push)`);
    }
    // Import SOPs from the GitHub brain mirror (/data/brain/SOPs/) into the
    // locally authored SOPs directory (/data/Company-brain/SOPs/) so they are
    // discoverable by listSOPs(). Imported SOPs are never overwritten — existing
    // authored SOPs in Company-brain take precedence (create-only semantics).
    const brainSopsDir = state.path("brain", "SOPs");
    const companySopsDir = state.path("Company-brain", "SOPs");
    if (existsSync(brainSopsDir)) {
        try {
            const { mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync: existsSyncFs } = await import("node:fs");
            const { join } = await import("node:path");
            mkdirSync(companySopsDir, { recursive: true });
            const brainDepts = readdirSync(brainSopsDir, { withFileTypes: true })
                .filter((d) => d.isDirectory())
                .map((d) => d.name);
            let imported = 0;
            for (const dept of brainDepts) {
                const companyDeptDir = join(companySopsDir, dept);
                if (!existsSyncFs(companyDeptDir))
                    mkdirSync(companyDeptDir, { recursive: true });
                const brainFiles = readdirSync(join(brainSopsDir, dept));
                for (const file of brainFiles) {
                    if (!file.endsWith(".md"))
                        continue;
                    const companyFile = join(companyDeptDir, file);
                    if (!existsSyncFs(companyFile)) {
                        const content = readFileSync(join(brainSopsDir, dept, file));
                        writeFileSync(companyFile, content);
                        imported += 1;
                    }
                }
            }
            if (imported > 0)
                log(`imported ${imported} SOP(s) from /data/brain/SOPs/ to /data/Company-brain/SOPs/`);
        }
        catch (err) {
            log(`SOP import skipped: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    const audit = new AuditLog(state);
    const policy = new PolicyEngine(loadPolicy(state), {
        spentTodayUsd: () => audit.spentTodayUsd(config.owner.timezone),
    });
    const approvals = new ApprovalStore(state);
    const scheduler = new Scheduler(state);
    const contacts = new ContactStore(state, { warn: log });
    const memory = new MemoryStore(state);
    const a2aStore = new A2AStore(state);
    const model = opts.model ?? resolveModel(config.model.primary, env);
    const modelSpec = `${model.provider}/${model.id}`;
    const inkbox = inkboxSettings(env, config);
    const a2a = inkbox ? new InkboxA2A({
        apiKey: inkbox.apiKey,
        handle: inkbox.handle,
        ...(env.INKBOX_BASE_URL ? { baseUrl: env.INKBOX_BASE_URL } : {}),
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    }) : undefined;
    const externalUserId = inkbox?.handle ?? config.agent.handle ?? "owner";
    // Outbox: Inkbox when configured, else console. A caller-supplied outbox wins (tests).
    // Whatever the transport, `chat` replies are buffered for the HTTP layer: that channel
    // is the dashboard or CLI waiting on a response, not a wire Inkbox can deliver on.
    let channel;
    let outbox;
    let chatBuffer;
    if (opts.outbox) {
        if (opts.outbox instanceof InkboxChannel)
            channel = opts.outbox;
        const wrapped = new ChatAwareOutbox(opts.outbox);
        outbox = wrapped;
        chatBuffer = wrapped.chat;
    }
    else if (inkbox) {
        channel = new InkboxChannel({
            apiKey: inkbox.apiKey,
            handle: inkbox.handle,
            identityId: inkbox.identityId,
            ...(env.INKBOX_BASE_URL ? { baseUrl: env.INKBOX_BASE_URL } : {}),
            ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
        });
        const wrapped = new ChatAwareOutbox(channel);
        outbox = wrapped;
        chatBuffer = wrapped.chat;
    }
    else {
        const console_ = new ConsoleOutbox({ logger: log });
        outbox = console_;
        chatBuffer = console_.chat;
        log("Inkbox not configured: replies go to the console outbox");
    }
    const registry = new ToolRegistry();
    const promptSections = [];
    registry.registerMany(coreTools({
        memory,
        scheduler,
        approvals,
        audit,
        config,
        outbox,
        workspaceDir: state.path("workspace"),
        onApprovalSettled: (approval, approved) => runtime.afterApproval(approval, approved),
        // Image generation rides on an OpenAI-compatible key: a dedicated IMAGE_API_KEY, else the model key
        // (an OpenAI-compatible proxy that forwards /images/generations works too). The shell never sees either.
        ...(env.IMAGE_API_KEY || env.OPENAI_API_KEY
            ? {
                images: {
                    apiKey: (env.IMAGE_API_KEY || env.OPENAI_API_KEY),
                    ...(env.IMAGE_BASE_URL || env.OPENAI_BASE_URL ? { baseUrl: env.IMAGE_BASE_URL || env.OPENAI_BASE_URL } : {}),
                    ...(env.IMAGE_MODEL ? { model: env.IMAGE_MODEL } : {}),
                },
            }
            : {}),
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
        ...(env.BRAVE_SEARCH_API_KEY ? { searchApiKey: env.BRAVE_SEARCH_API_KEY } : {}),
    }));
    if (env.CONTEXT_DEV_API_KEY) {
        registry.registerMany(contextTools({
            apiKey: env.CONTEXT_DEV_API_KEY,
            ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
        }));
    }
    // Messaging needs Inkbox. send_file does not: without a wire it still hands files
    // to the dashboard chat, which is how `instinct chat` and the smoke test get them.
    const callOrigination = callOriginationFrom(env);
    if (channel)
        registry.registerMany(messagingTools({ channel, contacts, config, dataDir: state.root, ...(callOrigination ? { callOrigination } : {}) }));
    else
        registry.register(sendFileTool({ contacts, config, dataDir: state.root }));
    // Voice AI speaks as the owner's assistant. Only a chosen voice (INKBOX_VOICE or config.json agent.voice)
    // triggers the write: the config is a full replace on Inkbox, and an unset voice keeps the org default.
    const voice = env.INKBOX_VOICE?.trim() || config.agent.voice?.trim();
    if (channel && voice) {
        const ch = channel;
        const set = await safely(log, "phone voice", async () => {
            await ch.setVoiceConfig({ voice, instructions: voiceInstructions(config.owner.name) });
            return true;
        });
        if (set)
            log(`phone voice: ${voice}`);
    }
    const hydrator = channel ? new InkboxInboundHydrator({
        channel,
        mediaDir: state.path("workspace", "inbound"),
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    }) : undefined;
    registry.registerMany(fileTools(state.path("workspace"), { env }));
    // Web app deploys through Ample: with the deployer's credential, or with an
    // account this agent signs up for itself on the first deploy (AMPLE_SIGNUP=1),
    // which is how every person behind a shared gateway gets an account of their own.
    const ample = ampleCredentials(env);
    const ampleSignup = !ample && env.AMPLE_SIGNUP === "1";
    if (ample || ampleSignup) {
        const workspace = state.path("workspace");
        const ownerEmail = config.owner.emails[0];
        registry.registerMany(ampleTools({
            ...(ample
                ? { credentials: ample }
                : {
                    signup: {
                        file: state.path("secrets", "ample.json"),
                        name: `open-instinct-${config.agent.handle ?? "agent"}`,
                        ...(ownerEmail ? { ownerEmail } : {}),
                    },
                }),
            workspaceDir: workspace,
            resolvePath: (requested) => resolveInsideWorkspace(workspace, requested),
            env,
            ...(env.AMPLE_API_URL ? { apiUrl: env.AMPLE_API_URL } : {}),
            ...(env.AMPLE_BIN ? { bin: env.AMPLE_BIN } : {}),
            ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
        }));
        log(`ample: web app deploys on (${ample ? "shared credential" : "own account on first deploy"})`);
    }
    // Computer: in-VM desktopd, hosted Maritime Computers MCP, or nothing.
    const computer = await safely(log, "computer", () => detectComputer({
        mode: config.computer.mode,
        desktopdUrl: config.computer.desktopdUrl,
        maritimeMcpUrl: config.computer.maritimeMcpUrl ?? env.MARITIME_COMPUTERS_MCP_URL ?? DEFAULT_MARITIME_MCP_URL,
        maritimeApiKey: env.MARITIME_API_KEY,
        externalUserId,
        // Maritime starts the desktop stack in the background; desktopd may still be coming up.
        // A hosted agent (MARITIME_AGENT_ID present) runs on a Maritime VM, so treat it like
        // MARITIME_DESKTOP=1 even when the platform flag is missing: otherwise a slow desktopd
        // start is mistaken for "no desktop" and the agent reports computer: none.
        expectDesktopd: env.MARITIME_DESKTOP === "1" || Boolean(env.MARITIME_AGENT_ID),
        ...(env.MARITIME_AGENT_ID ? { agentId: env.MARITIME_AGENT_ID } : {}),
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
        logger: log,
    }));
    if (computer) {
        const tools = await safely(log, "computer tools", () => computer.tools());
        if (tools && tools.length > 0) {
            registry.registerMany(tools);
            promptSections.push(computerGuidance());
            log(`computer: ${computer.describe()}`);
        }
    }
    // Apps through Composio, when the deployer gave us a key. The key is the switch:
    // config.apps.enabled only records that a toolkit list was seeded. A list of
    // `all` (or `*`) drops the allowlist so any app can be connected by name.
    let apps;
    let appsConnected;
    if (env.COMPOSIO_API_KEY) {
        const toolkits = config.apps.toolkits.length > 0 ? config.apps.toolkits : DEFAULT_TOOLKITS;
        // Direct mode lists one tool per app action; router mode lists Composio's meta tools only.
        // OpenAI-style chat completions (the Maritime LLM proxy) cap a request at 128 tools.
        const { mode, reason } = composioModeFor(env, model.api);
        const composio = new ComposioApps({ apiKey: env.COMPOSIO_API_KEY, userId: externalUserId, toolkits, mode, state, logger: log });
        log(`apps: composio ${composio.mode} mode (${composio.allToolkits ? "all toolkits always use router" : reason})`);
        const connected = await safely(log, "apps", async () => {
            await composio.connect();
            const tools = await composio.tools();
            const status = await composio.connectedToolkits();
            return { tools, status };
        });
        if (connected) {
            apps = composio;
            registry.registerMany(connected.tools);
            registry.registerMany(appsTools({ apps: composio }));
            const on = connected.status.filter((s) => s.connected).map((s) => s.slug);
            const missing = connected.status.filter((s) => !s.connected).map((s) => s.slug);
            appsConnected = on;
            promptSections.push(appsGuidance(on, missing, { anyApp: composio.allToolkits, unavailable: composio.unavailableToolkits }));
            log(`apps: ${connected.tools.length} tools${composio.allToolkits ? " (any app by name)" : ""}, connected: ${on.join(", ") || "none"}`);
        }
    }
    // Atomic Mail: an inbox of the agent's own, when the deployer gave us a key. The key is
    // the switch. With it unset nothing here runs and nothing else changes.
    let mailbox;
    if (env.ATOMIC_MAIL_API_KEY) {
        const backend = new AtomicMailBackend({
            apiKey: env.ATOMIC_MAIL_API_KEY,
            ...(env.ATOMIC_MAIL_MCP_URL ? { url: env.ATOMIC_MAIL_MCP_URL } : {}),
            ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
            logger: log,
        });
        const connected = await safely(log, "atomicmail", async () => ({ tools: await backend.tools(), address: await backend.address() }));
        if (connected && connected.tools.length > 0) {
            mailbox = backend;
            registry.registerMany(connected.tools);
            promptSections.push(atomicMailGuidance(connected.address));
            log(`atomicmail: ${connected.tools.length} tools${connected.address ? ` (${connected.address})` : ""}`);
        }
    }
    // No Composio key: the model still gets an apps_connect tool, so "connect my Gmail"
    // produces one precise sentence about what to set up instead of an invented screen.
    if (!apps)
        registry.register(appsNotConfiguredTool());
    // Trusted network: contacts, tiers, grants, A2A.
    registry.registerMany(networkTools({
        contacts,
        policy,
        config,
        audit,
        outbox,
        a2aStore,
        ...(a2a ? { a2a } : {}),
        ...(env.INKBOX_ADMIN_API_KEY
            ? {
                provisioner: new InkboxProvisioner({
                    adminApiKey: env.INKBOX_ADMIN_API_KEY,
                    ...(env.INKBOX_BASE_URL ? { baseUrl: env.INKBOX_BASE_URL } : {}),
                    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
                }),
            }
            : {}),
    }));
    // Payments: a Stripe Link agent wallet, when the Link OAuth client and Stripe key are set.
    let wallet;
    const payments = paymentsEnv(env);
    if (payments) {
        const mod = opts.payments ?? (await loadPaymentsModule());
        if (!mod) {
            log("payments: LINK_* set but @open-instinct/payments is not installed; skipping");
        }
        else {
            const built = await safely(log, "payments", () => {
                const w = new mod.LinkWallet({
                    state,
                    clientId: payments.clientId,
                    clientSecret: payments.clientSecret,
                    publishableKey: payments.publishableKey,
                    redirectUri: payments.redirectUri,
                    ...(config.agent.handle ? { statePrefix: config.agent.handle } : {}),
                    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
                });
                return { wallet: w, tools: mod.paymentsTools({ wallet: w, outbox, config, audit, state }) };
            });
            if (built) {
                wallet = built.wallet;
                registry.registerMany(built.tools);
                log(`payments: Link wallet ${wallet.isConnected() ? "connected" : "not connected yet"}, callback ${payments.redirectUri}`);
            }
        }
    }
    const skillsDir = resolveSkillsDir({ explicit: opts.skillsDir, env, packageUrl: import.meta.url });
    // The image's skills/ first, then the owner's <data>/skills. Skills are re-read every 30 s, so one
    // installed there after boot (a git clone, a SKILL.md the agent wrote) is in the index and loadable
    // by name on the next message. Built-ins win a name clash, and an owner skill is private (only the
    // owner sees or loads it) unless its frontmatter says `visibility: public`.
    const ownerDir = ownerSkillsDir(state.root);
    const skillCatalog = createSkillCatalog({
        builtinDirs: skillsDir && resolve(skillsDir) !== resolve(ownerDir) ? skillsDir : undefined,
        ownerDir,
        log,
        refreshMs: SKILLS_REFRESH_MS,
    });
    skillCatalog.list();
    // Registered even with no skill yet, and even when every skill is hidden: those load by name.
    registry.register(loadSkillTool(skillCatalog.list));
    // Make the two "company brain" roots discoverable: an imported GitHub mirror
    // under /data/brain (written by the gateway) and a locally authored store
    // under /data/Company-brain (SOPs, research). They are intentionally separate.
    const brainRoots = [];
    if (existsSync(state.path("brain")))
        brainRoots.push("imported GitHub mirror: /data/brain" + (env.BRAIN_REPO ? ` (git repo: ${env.BRAIN_REPO}, push changes with git add/commit/push)` : ""));
    if (existsSync(state.path("Company-brain")))
        brainRoots.push("locally authored (SOPs, research): /data/Company-brain");
    // Scan both brain directories for file structure and key content.
    const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", ".next", "vendor", ".venv", "venv", "__pycache__", "coverage"]);
    const KEY_FILES = ["README.md", "index.md", "ICP.md", "overview.md", "company_overview.md"];
    function scanBrainDir(dirPath) {
        const files = [];
        try {
            const walk = (dir, prefix) => {
                let entries;
                try {
                    entries = readdirSync(dir, { withFileTypes: true });
                }
                catch {
                    return;
                }
                for (const entry of entries) {
                    const fullPath = join(dir, entry.name);
                    const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
                    if (entry.isDirectory()) {
                        if (!SKIP_DIRS.has(entry.name)) {
                            walk(fullPath, relPath);
                        }
                    }
                    else if (entry.isFile()) {
                        files.push(relPath);
                    }
                }
            };
            walk(dirPath, "");
        }
        catch {
            /* directory doesn't exist or isn't readable */
        }
        return files;
    }
    const brainIndex = [];
    const brainKeyContent = [];
    if (existsSync(state.path("brain"))) {
        const brainFiles = scanBrainDir(state.path("brain"));
        brainIndex.push(`# /data/brain (imported GitHub mirror${env.BRAIN_REPO ? `, git repo: ${env.BRAIN_REPO}` : ""})`);
        brainIndex.push(`Files (${brainFiles.length}):`);
        brainIndex.push(...brainFiles.slice(0, 100).map((f) => `- ${f}`));
        if (brainFiles.length > 100)
            brainIndex.push(`... and ${brainFiles.length - 100} more files`);
        for (const keyFile of KEY_FILES) {
            const keyPath = join(state.path("brain"), keyFile);
            if (existsSync(keyPath)) {
                try {
                    const content = readFileSync(keyPath, "utf8").slice(0, 3000);
                    brainKeyContent.push(`## /data/brain/${keyFile}\n${content}`);
                }
                catch {
                    /* skip unreadable */
                }
            }
        }
    }
    if (existsSync(state.path("Company-brain"))) {
        const companyFiles = scanBrainDir(state.path("Company-brain"));
        brainIndex.push(`# /data/Company-brain (locally authored SOPs, research)`);
        brainIndex.push(`Files (${companyFiles.length}):`);
        brainIndex.push(...companyFiles.slice(0, 100).map((f) => `- ${f}`));
        if (companyFiles.length > 100)
            brainIndex.push(`... and ${companyFiles.length - 100} more files`);
        for (const keyFile of KEY_FILES) {
            const keyPath = join(state.path("Company-brain"), keyFile);
            if (existsSync(keyPath)) {
                try {
                    const content = readFileSync(keyPath, "utf8").slice(0, 3000);
                    brainKeyContent.push(`## /data/Company-brain/${keyFile}\n${content}`);
                }
                catch {
                    /* skip unreadable */
                }
            }
        }
    }
    if (brainRoots.length > 0) {
        promptSections.push("# Company brain roots\n" +
            "Two separate roots, do not mix their write semantics:\n" +
            brainRoots.map((r) => "- " + r).join("\n") +
            (brainIndex.length > 0 ? "\n\n" + brainIndex.join("\n") : "") +
            "\nGateway-pushed files under /data/brain are a mirror of an upstream GitHub repo and may be refreshed wholesale; never put authored SOPs there. SOPs you author go under /data/Company-brain/SOPs/... (via generate_dynamic_sop when AgentRun is enabled)." +
            (env.BRAIN_REPO ? `\n\n# Git version control for company brain\n` +
                `The company brain at /data/brain is a git clone of ${env.BRAIN_REPO}.\n` +
                `You have full git capability: clone, pull, add, commit, push.\n` +
                `Use bash to run git commands (e.g., git status, git add, git commit, git push).\n` +
                `Git identity is configured. Use git to version-control changes to the company brain.\n` +
                `To push changes: cd /data/brain && git add . && git commit -m "message" && git push` : ""));
    }
    if (brainKeyContent.length > 0) {
        promptSections.push("# Key company brain documents (auto-loaded on boot)\n" +
            brainKeyContent.join("\n\n---\n\n") +
            "\nThese key documents were read on boot and provide immediate context about the company. Use them when answering questions about company structure, ICP, outbound campaigns, etc.");
    }
    if (brainRoots.length > 0) {
        promptSections.push("# Reading company brain files\n" +
            "The file tools (read/ls/grep/write/edit) only work inside /data/workspace. Company brain files live in /data/brain and /data/Company-brain, which are OUTSIDE the workspace. " +
            "To read brain files, use bash:\n" +
            "  cd /data/brain && cat <filename>\n" +
            "  cd /data/Company-brain && cat <filename>\n" +
            "  cd /data/brain && find . -name '*.md' | head -50\n" +
            "  cd /data/brain && git status\n" +
            "Always check the brain before answering questions about company context — don't guess.");
    }
    const staticSections = promptSections.join("\n\n");
    // Built per conversation, so each principal's index lists only the skills they may load.
    const skillsPrompt = (principal) => {
        const parts = [staticSections, formatSkillsIndex(skillsFor(skillCatalog.list(), principal))].filter((p) => Boolean(p && p.trim()));
        return parts.length > 0 ? parts.join("\n\n") : undefined;
    };
    // eslint-disable-next-line prefer-const
    let runtime;
    runtime = new AgentRuntime({
        state,
        config,
        policy,
        approvals,
        audit,
        scheduler,
        contacts,
        memory,
        registry,
        model,
        outbox,
        a2aStore,
        ...(a2a ? { loadA2ATask: (taskId) => a2a.getTask(taskId) } : {}),
        skillsPrompt,
        streamFn: opts.streamFn ?? streamSimple,
        getApiKey: (provider) => apiKeyFor(provider, env),
        // Core cannot import the network package; the server bridges OIP and the network guidance.
        describeData: describeDataPart,
        promptExtra: promptExtraFor,
        setupSummary: () => setupSummaryFor({
            inkbox: inkbox ? { handle: inkbox.handle } : undefined,
            computerKind: computer?.kind,
            apps: apps ? { connected: appsConnected ?? [], anyApp: apps.allToolkits, toolkits: apps.toolkitSlugs } : undefined,
            wallet: wallet ? { connected: wallet.isConnected() } : undefined,
        }),
        ...(env.INSTINCT_REPLY_BUDGET_MS ? { replyBudgetMs: Number(env.INSTINCT_REPLY_BUDGET_MS) } : {}),
    });
    // AgentRun workflow integration — opt-in via INSTINCT_AGENTRUN=1.
    // Registers the `agentrun` tool so the agent can author, inspect, and run
    // typed workflows with recovery and decision recording.
    let agentrunStore;
    let agentrunDeps;
    let agentrunTelemetry;
    if (env.INSTINCT_AGENTRUN === "1") {
        agentrunStore = new WorkflowStore(state);
        const agentrunScratchpad = new Scratchpad(state);
        agentrunTelemetry = initTelemetry({
            serviceName: "instinct-agent",
            serviceVersion: process.env.npm_package_version,
            log,
        });
        agentrunDeps = makeAdapters({
            runtime,
            registry,
            policy,
            approvals,
            audit,
            outbox,
            model,
            state,
            ownerPrincipal: () => runtime.ownerPrincipal(),
            channel: "chat",
            now: () => new Date(),
            scratchpad: agentrunScratchpad,
            telemetry: agentrunTelemetry,
        });
        registry.register(agentrunTool({ store: agentrunStore, adapters: agentrunDeps, stateDir: state, registry }));
        registry.register(sopArchitectTool({ stateDir: state, composio: apps, defaultTools: config.apps.toolkits, scheduler }));
        registry.register(sopCheckRequiredToolsTool({ stateDir: state, composio: apps }));
        registry.register(sopResearchToolAlternativesTool({ stateDir: state }));
        registry.register(sopProactiveNudgeTool({ stateDir: state, composio: apps }));
        registry.register(sopVisualizeRoleMapTool({ stateDir: state }));
        registry.register(sopOptimizeTool({ stateDir: state }));
        registry.register(platformApproveTool({ stateDir: state, slackWebhookUrl: process.env.SLACK_WEBHOOK_URL }));
        registry.register(platformOverrideTool({ stateDir: state }));
        registry.register(workflowTraceTool({ stateDir: state }));
        registry.register(pipelineStatusTool({ stateDir: state }));
        registry.register(pipelinePrefsTool({ stateDir: state }));
        registry.register(pipelinePresetTool({ stateDir: state }));
        registry.register(pipelineScheduleTool({ stateDir: state }));
        registry.register(icmToDslTool({ stateDir: state }));
        registry.register(nudgeGateTool({ stateDir: state }));
        registry.register(registerLoopTool({ stateDir: state }));
        // Execution-discipline tools: checkpoint, batch, fallback
        registry.register(sopCheckpointTool({ stateDir: state }));
        registry.register(sopBatchTool({ stateDir: state }));
        registry.register(sopFallbackTool({ stateDir: state }));
        // Code-level pipeline store (no legacy migration; legacy records removed).
        const pipelineStore = new PipelineStore(state);
        // Wire the condition evaluator for scheduled cron gating.
        scheduler.setConditionEvaluator(async (entry) => {
            if (!entry.condition)
                return true;
            return evaluateCondition(entry.condition, {
                stateDir: state,
                pipelineStore,
                approvalStore: approvals,
                auditLog: audit,
            });
        });
        // Auto-register the daily proactive SOP nudge schedule on first boot so nudges
        // do not depend on a manual enable_schedule call. Idempotent: an existing
        // entry with this name is left untouched.
        try {
            if (!scheduler.list().some((e) => e.name === "sop-proactive-nudge-daily")) {
                scheduler.create({
                    name: "sop-proactive-nudge-daily",
                    prompt: "Run sop_proactive_nudge with action='scan'. If a nudge is allowed and returned, send the compact role-aware nudge message to the owner.",
                    enabled: true,
                    cron: "0 9 * * *",
                    tz: "UTC",
                });
                log("agentrun: auto-registered daily proactive SOP nudge schedule");
            }
        }
        catch (err) {
            log(`agentrun: failed to auto-register nudge schedule: ${err.message}`);
        }
        // Auto-register additional boot-time schedules for the loop capability.
        // All are idempotent: existing entries with the same name are left untouched.
        try {
            if (!scheduler.list().some((e) => e.name === "pending-approvals-check")) {
                scheduler.create({
                    name: "pending-approvals-check",
                    prompt: "Check for pending owner approvals older than 4 hours. If any exist, nudge the owner to review them.",
                    enabled: true,
                    cron: "0 */4 * * *",
                    tz: "UTC",
                    condition: "pending_approvals_older_than(4h) > 0",
                });
                log("agentrun: auto-registered pending approvals check schedule");
            }
        }
        catch (err) {
            log(`agentrun: failed to auto-register pending approvals check: ${err.message}`);
        }
        try {
            if (!scheduler.list().some((e) => e.name === "weekly-sop-review")) {
                scheduler.create({
                    name: "weekly-sop-review",
                    prompt: "Review all SOPs in Company-brain for disconnected Composio tools, stale schedules, and graduation candidates (Hybrid SOPs with 5+ consecutive checkpoint approvals). Surface any actionable findings to the owner.",
                    enabled: true,
                    cron: "0 10 * * 1",
                    tz: "UTC",
                    condition: "always",
                });
                log("agentrun: auto-registered weekly SOP review schedule");
            }
        }
        catch (err) {
            log(`agentrun: failed to auto-register weekly SOP review: ${err.message}`);
        }
        try {
            if (!scheduler.list().some((e) => e.name === "nightly-sop-sync")) {
                scheduler.create({
                    name: "nightly-sop-sync",
                    prompt: "Copy approved SOPs from Company-brain into /data/brain so they are included in the nightly GitHub brain push.",
                    enabled: true,
                    cron: "0 2 * * *",
                    tz: "UTC",
                    condition: "always",
                });
                log("agentrun: auto-registered nightly SOP sync schedule");
            }
        }
        catch (err) {
            log(`agentrun: failed to auto-register nightly SOP sync: ${err.message}`);
        }
        // Auto-register schedules declared in SOP frontmatter. Idempotent by cron name.
        try {
            const sopsDir = state.path("Company-brain", "SOPs");
            if (existsSync(sopsDir)) {
                const sopRelPaths = listSOPs(state);
                for (const relPath of sopRelPaths) {
                    try {
                        const fullPath = join(sopsDir, relPath);
                        if (!existsSync(fullPath))
                            continue;
                        const content = readFileSync(fullPath, "utf8");
                        const doc = parseSOP(content);
                        if (!doc || !doc.frontmatter.schedule)
                            continue;
                        const { schedule } = doc.frontmatter;
                        const cronName = `sop-${sopSlug(doc.frontmatter.title)}`;
                        if (scheduler.list().some((e) => e.name === cronName))
                            continue;
                        scheduler.create({
                            name: cronName,
                            prompt: schedule.prompt ?? `Run the SOP "${doc.frontmatter.title}".`,
                            enabled: true,
                            cron: schedule.cron,
                            tz: schedule.tz ?? "UTC",
                            condition: schedule.condition,
                        });
                        log(`agentrun: auto-registered SOP schedule "${cronName}"`);
                    }
                    catch {
                        // Skip individual SOP parse errors; don't fail boot.
                    }
                }
            }
        }
        catch (err) {
            log(`agentrun: failed to auto-register SOP schedules: ${err.message}`);
        }
        // Inject the owner's pipeline mode preference into the AgentRun prompt so
        // the agent knows whether to auto-advance or confirm per stage.
        const pipelinePrefs = readPipelinePrefs(state);
        promptSections.push(`Pipeline mode: ${pipelinePrefs.mode}. ` +
            `auto = stages run back-to-back with only "Run now? / Run on a schedule?" prompts. ` +
            `guided = per-stage confirmations. ` +
            `Change with pipeline_prefs (set mode=auto|guided).\n`);
        promptSections.push("# AgentRun workflows\n" +
            "You have access to the `agentrun` tool for authoring and running typed, multi-step workflows. " +
            "Use it when a task benefits from checkpoints, structured decisions, recovery, or a sequence of " +
            "tool calls that must be inspected before committing. Workflows run under the same policy guard " +
            "as your direct tool calls: capabilities, tiers, spend limits, and approvals all apply.\n\n" +
            "You also have `workflow_trace` to dry-run an ICM workspace (folder-as-architecture) and report " +
            "Route/Budget/Catalog/Paths verdicts before trusting it with a task. An AgentRun workflow that " +
            "declares a `preflight.icmRoot` runs this trace first and escalates before any step if a check " +
            "fails.\n\n" +
            "When the owner speaks in plain language (\"automate X\", \"document X\", \"status\"), use the " +
            "`pipeline-guide` skill to walk them through SOP -> ICM -> tracer -> DSL with confirmations and " +
            "compact summaries. Do not make them type technical prompts.\n\n" +
            "For fully automatic runs, use the `pipeline-runner` skill (auto mode): it persists pipeline " +
            "state under <state>/agentrun/pipelines/ and surfaces only 'Run now? (yes/no)' and " +
            "'Run on a schedule? (yes/no)'.\n\n" +
            "# SOP Authoring & Role Map\n" +
            "You have access to `generate_dynamic_sop` to create OKF-compliant Standard Operating Procedures, " +
            "`sop_check_required_tools` to verify which required apps are connected via Composio, and " +
            "`sop_proactive_nudge` for role-aware proactive nudges and Hybrid-to-Automated graduation. " +
            "Every SOP defines an explicit Role Map ('Where You Fit vs. Where the Agent Fits') based on its " +
            "`execution_classification` (`Manual` | `Hybrid` | `Fully_Automated`). Always surface this Role Map " +
            "to the owner when creating or nudging about an SOP while keeping internal engine stages (ICM/tracer/DSL) " +
            "abstracted away. SOPs are written to <data>/Company-brain/SOPs/<department>/<sop_title>.md.\n\n" +
            "Nudges are opt-in by schedule: a daily proactive SOP nudge is auto-registered on first boot when " +
            "AgentRun is enabled. After creating the first SOP, if that daily schedule is not already active, " +
            "offer to enable it with `sop_proactive_nudge` (action='enable_schedule') so nudges run automatically.\n\n" +
            "# Observability Layer\n" +
            "AgentRun is also your observability layer. Before any state-changing action, check the idempotency " +
            "scratchpad for an existing result so you never execute the same state-changing step twice. Every " +
            "turn is traced under <data>/agentrun/traces/<turnId>/trace.json, recording input, tools called, " +
            "decisions, approvals, spend, and outcome — you can list traces with GET /agentrun/traces and " +
            "inspect one with GET /agentrun/traces/<turnId>. Scratchpad keys are listed at GET " +
            "/agentrun/scratchpad. When you find yourself doing the same multi-step procedure more than once, " +
            "author it as an AgentRun DSL workflow (`agentrun` action='save'), give it a preflight ICM trace " +
            "if it touches a folder workspace, and run it with `agentrun` action='run' so it is checkpointed, " +
            "recoverable, and auditable. Do not repeat ad-hoc tool chains — capture them as workflows.\n\n" +
            "# SOP Execution Discipline — Proactive Checkpoints\n" +
            "When executing a Hybrid SOP's agent-owned steps (e.g. Steps 4–13), you MUST proactively push " +
            "progress to the owner. Never make the owner ask \"any progress?\" and never reply with just \"On it...\"\n" +
            "\n" +
            "1. Before starting agent-owned steps, call `sop_checkpoint` (action='record') with initial state: " +
            "completed=0, current item = first work item, verified=0, titleLevel=0, unresolved=total items. " +
            "Then message the owner with concrete numbers.\n" +
            "2. After completing each agent step, call `sop_checkpoint` (action='record') with updated counts " +
            "and message the owner: \"Step N complete: <item> — <verified> verified, <titleLevel> title-level, " +
            "<unresolved> unresolved. Moving to <next item>.\"\n" +
            "3. Ship ranked partial batches incrementally via `sop_batch` (action='record') as items complete — " +
            "do not wait for all items to finish before sending anything.\n" +
            "4. When your primary source/tool is blocked (rate-limited, not a login wall), call `sop_fallback` " +
            "(action='set' if not already defined, then action='read') and proceed down the fallback hierarchy " +
            "(e.g. LinkedIn browser → public web/company pages → Apollo/people search tools). Do not stall.\n" +
            "5. At login walls, keep current behavior — do not fall back past the wall.\n" +
            "6. The owner's human checkpoints (e.g. Steps 1, 2, 3, 14 in a Hybrid SOP) still require explicit " +
            "owner approval before you continue. Agent-owned steps run autonomously but must be checkpointed.\n" +
            "7. Every status message must contain concrete numbers (N/M completed, counts per category). No vague " +
            "status like \"still working\" or \"behind.\"\n");
    }
    // Agent snapshot for template creation (INSTINCT_AGENTRUN=1).
    // Exposes the agent's config, persona, instructions and skills so the owner
    // can save a snapshot as a reusable template.
    let snapshot;
    let snapshotPush;
    if (env.INSTINCT_AGENTRUN === "1") {
        snapshot = async () => {
            const skills = skillCatalog.list().map((s) => ({
                name: s.name,
                description: s.description,
                visibility: s.visibility,
            }));
            return {
                config,
                persona: readPersona(state),
                instructions: readAgentsInstructions(state),
                skills,
            };
        };
        // Push the snapshot to the gateway on startup so the owner can save it as a template.
        // The gateway URL is GATEWAY_PUBLIC_URL (set during provisioning).
        const gatewayBaseUrl = env.GATEWAY_PUBLIC_URL?.replace(/\/+$/, "");
        if (gatewayBaseUrl) {
            const snapshotPushUrl = `${gatewayBaseUrl}/api/agent/snapshot-push`;
            const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
            snapshotPush = async (snap) => {
                let lastError;
                // Retry up to 3 times with exponential backoff (1s, 2s) to survive
                // transient gateway unavailability on agent boot.
                for (let attempt = 0; attempt < 3; attempt++) {
                    try {
                        await fetch(snapshotPushUrl, {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ ...snap, handle: env.INKBOX_AGENT_HANDLE?.trim() || config.agent.handle }),
                        });
                        return; // success
                    }
                    catch (err) {
                        lastError = err;
                        if (attempt < 2)
                            await sleep(1000 * (attempt + 1));
                    }
                }
                log(`snapshot.push_failed: ${env.INKBOX_AGENT_HANDLE?.trim() || config.agent.handle}: ${lastError?.message}`);
            };
            const initialSnap = await snapshot();
            void snapshotPush({ ...initialSnap, snapshotAt: new Date().toISOString() });
            // Re-push periodically so a gateway restart (which wipes the in-memory
            // snapshot map) is healed without recreating the VM. Only fires while awake.
            const pushInterval = setInterval(() => {
                void snapshot().then((s) => snapshotPush?.({ ...s, snapshotAt: new Date().toISOString() })).catch(() => undefined);
            }, 5 * 60 * 1000);
            pushInterval.unref();
        }
    }
    const stopScheduler = scheduler.start((entry) => runtime.runScheduled(entry));
    let sync;
    if (env.MARITIME_BACKEND_URL && env.MARITIME_INTERNAL_TOKEN && env.MARITIME_AGENT_ID) {
        sync = createScheduleSync({
            backendUrl: env.MARITIME_BACKEND_URL,
            token: env.MARITIME_INTERNAL_TOKEN,
            agentId: env.MARITIME_AGENT_ID,
            read: () => scheduler.toMaritimeSchedules(),
            ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
            logger: log,
        });
        await sync.push(true);
        sync.start();
    }
    const toolCount = registry.all().length;
    if (model.api === "openai-completions" && toolCount > OPENAI_COMPLETIONS_TOOL_LIMIT) {
        log(`warning: ${toolCount} tools registered, but ${modelSpec} accepts at most ${OPENAI_COMPLETIONS_TOOL_LIMIT} per request, ` +
            "so owner replies will fail. Set COMPOSIO_MODE=router or shorten COMPOSIO_TOOLKITS.");
    }
    log(`agent "${config.agent.name}" ready: model ${modelSpec}, ${toolCount} tools, data ${state.root}`);
    return {
        runtime,
        state,
        config,
        scheduler,
        outbox,
        computerKind: computer?.kind,
        apps,
        appsConnected,
        startedAt,
        modelSpec,
        chatBuffer,
        ...(wallet ? { wallet } : {}),
        ...(hydrator ? { hydrateInbound: (message) => hydrator.hydrate(message) } : {}),
        ...(channel ? { onCallEnded: callReporter(channel, (text, key) => runtime.relayToOwner(text, key), log) } : {}),
        ...(agentrunStore && agentrunDeps
            ? {
                agentrun: {
                    store: agentrunStore,
                    adapters: agentrunDeps,
                    stateDir: state,
                    run: (workflow, input, options) => runWorkflowWithRecovery(workflow, input, agentrunDeps, state, options),
                },
            }
            : {}),
        ...(snapshot ? { snapshot } : {}),
        ...(snapshotPush ? { snapshotPush } : {}),
        async close() {
            stopScheduler();
            sync?.stop();
            await safely(log, "computer close", () => computer?.close());
            await safely(log, "apps close", () => apps?.close());
            await safely(log, "atomicmail close", () => mailbox?.close());
            await safely(log, "telemetry shutdown", () => shutdownTelemetry(agentrunTelemetry));
        },
    };
}
/** Env variable per Pi provider id. Anything not listed falls back to <PROVIDER>_API_KEY. */
export const PROVIDER_KEY_ENV = {
    "anthropic": ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"],
    "openai": ["OPENAI_API_KEY"],
    "openai-compatible": ["OPENAI_API_KEY", "OPENROUTER_API_KEY"],
    "openai-codex": ["OPENAI_API_KEY"],
    "google": ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    "google-gemini-cli": ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    "groq": ["GROQ_API_KEY"],
    "mistral": ["MISTRAL_API_KEY"],
    "xai": ["XAI_API_KEY"],
    "openrouter": ["OPENROUTER_API_KEY"],
    "deepseek": ["DEEPSEEK_API_KEY"],
    "cerebras": ["CEREBRAS_API_KEY"],
    "zai": ["ZAI_API_KEY"],
    "minimax": ["MINIMAX_API_KEY"],
    "github-copilot": ["COPILOT_GITHUB_TOKEN"],
    "amazon-bedrock": ["AWS_BEARER_TOKEN_BEDROCK"],
};
/**
 * Provider key from the env the server was handed (not process.env, so tests and
 * embedders control it). Pi would read process.env itself; passing the key keeps
 * the lookup in one place and lets `instinct dev` and embedders inject keys.
 */
export function apiKeyFor(provider, env) {
    const names = PROVIDER_KEY_ENV[provider] ?? [`${provider.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`];
    for (const name of names) {
        const value = env[name]?.trim();
        if (value)
            return value;
    }
    return undefined;
}
/** INKBOX_CALL_ORIGINATION, when it names a line Inkbox knows. Anything else is logged by the tool at boot. */
export function callOriginationFrom(env) {
    const raw = env.INKBOX_CALL_ORIGINATION?.trim().toLowerCase();
    if (!raw)
        return undefined;
    if (CALL_ORIGINATIONS.includes(raw))
        return raw;
    throw new Error(`INKBOX_CALL_ORIGINATION must be one of ${CALL_ORIGINATIONS.join(", ")}, not "${raw}"`);
}
/** The call.ended handler: fetch the transcript when the event has none, then one text to the owner. */
export function callReporter(channel, relay, log) {
    return async (event) => {
        await handleCallEnded(event, {
            fetchTranscript: (callId) => channel.callTranscript(callId),
            relayToOwner: (text) => relay(text, `system:call:${event.callId}`),
            logger: log,
        });
    };
}
function inkboxSettings(env, config) {
    const apiKey = env.INKBOX_API_KEY;
    const handle = env.INKBOX_AGENT_HANDLE ?? config.agent.handle;
    if (!apiKey || !handle)
        return undefined;
    return { apiKey, handle, identityId: env.INKBOX_IDENTITY_ID };
}
/** An Ample agent credential (preferred: it never expires) or a plain token. */
export function ampleCredentials(env) {
    const clientId = env.AMPLE_CLIENT_ID?.trim();
    const clientSecret = env.AMPLE_CLIENT_SECRET?.trim();
    if (clientId && clientSecret)
        return { clientId, clientSecret };
    const token = env.AMPLE_TOKEN?.trim();
    return token ? { token } : undefined;
}
/** Optional pieces must never stop the agent from booting. Log and go on. */
async function safely(log, what, fn) {
    try {
        return await fn();
    }
    catch (err) {
        log(`${what} unavailable: ${err.message}`);
        return undefined;
    }
}
//# sourceMappingURL=boot.js.map