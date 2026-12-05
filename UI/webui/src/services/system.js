/* =========================================================
   HOST SYSTEM ENVIRONMENT & WORKSPACE PROMPT SERVICE
   ========================================================= */
import { 
    DEFAULT_PERSONA_PROMPT, 
    SYSTEM_PROMPT_PRESETS, 
    CORE_TOOLS_PROMPT, 
    FOLLOWUP_SYSTEM_PROMPT 
} from "../config.js";
import { state, setActiveSystemPrompt } from "../state.js";
import { McpActiveTools } from "../tools/mcp/index.js";
import { formatCommentsForSystemPrompt } from "./file-comments.js";

let cachedSystemInfo = null;

// Rebuild system prompt whenever active MCP tools change
if (typeof window !== "undefined") {
    McpActiveTools.onChange(() => {
        rebuildActiveSystemPrompt();
    });
}

export function getActivePersonaPrompt() {
    if (state.activePersonaPrompt && state.activePersonaPrompt.trim()) {
        return state.activePersonaPrompt.trim();
    }
    const storedPreset = localStorage.getItem("multiai_system_preset") || "default";
    if (storedPreset === "custom") {
        const storedCustom = localStorage.getItem("multiai_custom_system_prompt");
        if (storedCustom && storedCustom.trim()) return storedCustom.trim();
    } else if (SYSTEM_PROMPT_PRESETS[storedPreset]) {
        return SYSTEM_PROMPT_PRESETS[storedPreset];
    }
    return DEFAULT_PERSONA_PROMPT;
}

export function buildFullSystemPrompt(workspace = null, personaOverride = null) {
    const persona = (typeof personaOverride === "string" && personaOverride.trim())
        ? personaOverride.trim()
        : getActivePersonaPrompt();

    const sections = [
        persona,
        CORE_TOOLS_PROMPT
    ];

    if (state.config?.Tools?.EnableMcp !== false) {
        const mcpTools = McpActiveTools.getActiveTools();
        if (mcpTools && mcpTools.length > 0) {
            let mcpPrompt = `[EXTERNAL MODEL CONTEXT PROTOCOL (MCP) TOOLS]:\n`;
            if (state.config?.Tools?.ExposeAllMcpTools) {
                mcpPrompt += `Active external tools from connected Model Context Protocol servers:\n`;
                for (const t of mcpTools) {
                    const desc = t.schema?.function?.description || t.description || "External MCP tool execution";
                    mcpPrompt += `- ${t.name}: ${desc}\n`;
                }
                mcpPrompt += `\nInvoke these tools by their registered names when the user's request matches their capabilities.`;
            } else {
                mcpPrompt += `External tools from connected MCP servers are available on-demand via list_mcp and call_mcp:\n`;
                mcpPrompt += `- list_mcp: Call list_mcp() to see connected servers and tool summaries, or list_mcp(server: "<server_id>") to inspect full parameter schemas for a specific server.\n`;
                mcpPrompt += `- call_mcp: Call call_mcp(tool: "<tool_name>", [server: "<server_id>"], args: {...}) to execute a discovered MCP tool.\n`;
                const servers = McpActiveTools.servers || [];
                if (servers.length > 0) {
                    const serverList = servers.map(s => {
                        const count = mcpTools.filter(t => (t.serverId || "").toLowerCase() === (s.id || "").toLowerCase()).length;
                        return `${s.id} (${count} tool${count === 1 ? '' : 's'})`;
                    }).join(", ");
                    mcpPrompt += `- Connected servers: ${serverList}\n`;
                }
            }
            sections.push(mcpPrompt.trim());
        }
    }

    if (cachedSystemInfo) {
        let envPrompt = `[HOST SYSTEM ENVIRONMENT]\n`;
        envPrompt += `- Operating System: ${cachedSystemInfo.osName} (${cachedSystemInfo.arch})\n`;
        envPrompt += `- Terminal Shell: ${cachedSystemInfo.shellName}\n`;
        envPrompt += `- Working Directory: ${cachedSystemInfo.cwd}\n`;
        if (cachedSystemInfo.username) envPrompt += `- Current User: ${cachedSystemInfo.username}\n`;

        if (Array.isArray(cachedSystemInfo.instructions) && cachedSystemInfo.instructions.length > 0) {
            envPrompt += `\n[TERMINAL & SHELL INSTRUCTIONS FOR THIS SYSTEM]:\n`;
            cachedSystemInfo.instructions.forEach(ins => {
                envPrompt += `- ${ins}\n`;
            });
        }
        sections.push(envPrompt.trim());
    }

    if (workspace && workspace.scratchDir) {
        const wsText = workspace.workspacePrompt || [
            `[WORKSPACE PATHS]:`,
            `- Chat ID: ${workspace.chatId}`,
            `- Conversation Root: ${workspace.chatDir}`,
            `- Scratch ($SCRATCH): ${workspace.scratchDir}`,
            `- Images: ${workspace.imagesDir}`
        ].join("\n");
        sections.push(wsText.trim());
    }

    const commentsPrompt = formatCommentsForSystemPrompt(state.currentChatId);
    if (commentsPrompt) {
        sections.push(commentsPrompt);
    }

    sections.push(FOLLOWUP_SYSTEM_PROMPT);

    return sections.filter(Boolean).join("\n\n");
}

export function rebuildActiveSystemPrompt(workspace = null, personaOverride = null) {
    const currentWorkspace = workspace || (state.currentChatId ? state.chatSessions[state.currentChatId]?.workspace : null);
    const full = buildFullSystemPrompt(currentWorkspace, personaOverride);
    setActiveSystemPrompt(full);
    return full;
}

export async function initSystemEnvironment() {
    try {
        const res = await fetch("/api/system-info");
        if (!res.ok) return;
        cachedSystemInfo = await res.json();
        state.hostSystemInfo = cachedSystemInfo;

        const currentSession = state.currentChatId ? state.chatSessions[state.currentChatId] : null;
        rebuildActiveSystemPrompt(currentSession?.workspace);
    } catch (e) {
        console.warn("Could not fetch system info:", e);
    }
}

export function syncActiveWorkspacePrompt(workspace) {
    rebuildActiveSystemPrompt(workspace);
}
