const { handleStatic } = require("./routes/static");
const {
    handleSystemInfo,
    handleConfig,
    handleModels,
    handleKoboldBaseUrl,
    handleKoboldProbe,
    handleLocalSession,
    handleLocalProbe,
    handleSandboxProfiles,
    handleSandboxSelect
} = require("./routes/config");
const { handleMedia, handleImageGenerate, handleImageStatus } = require("./routes/media");
const { handleFilesRoute } = require("./routes/files");
const { handleTaskRoute } = require("./routes/tasks");
const { handlePtyRoute } = require("./routes/pty");
const { handleSearchRoute } = require("./routes/search");
const { handleDeepSearchRoute } = require("./routes/deepsearch");
const { handleChat, handleAgentStream } = require("./routes/chat");
const { handleConversationsRoute } = require("./routes/conversations");
const { handleBuildProjectsRoute, handleValidateDirRoute } = require("./routes/build_projects");
const { handleBuildAgentRoute } = require("./routes/build_agent");
const { handleMcpRoute } = require("./routes/mcp");
const { handleHistoryRoute } = require("./routes/history");
const { handleSkillsRoute } = require("./routes/skills");
const { handleBrowserProxyRoute } = require("./routes/browser_proxy");
const { handleClientLog } = require("./routes/client_log");
const { sendJSON } = require("./utils");

async function routeRequest(req, res) {
    try {
        if (req.method === "OPTIONS") {
            res.writeHead(204, {
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
                "Access-Control-Allow-Headers": "Content-Type, Range, Authorization, X-Chat-ID"
            });
            return res.end();
        }

        const reqUrl = req.url.split("?")[0];

        // System info & config
        if ((req.method === "GET" || req.method === "HEAD") && reqUrl === "/api/system-info") {
            return handleSystemInfo(req, res);
        }
        if (reqUrl === "/api/config") {
            return handleConfig(req, res);
        }
        if ((req.method === "GET" || req.method === "HEAD") && reqUrl === "/api/models") {
            return handleModels(req, res);
        }
        if (req.method === "GET" && reqUrl === "/api/kobold/base_url") {
            return handleKoboldBaseUrl(req, res);
        }
        if (req.method === "POST" && reqUrl === "/api/kobold/probe") {
            return handleKoboldProbe(req, res);
        }
        // /api/local/* — new canonical routes (same handlers)
        if (req.method === "GET" && reqUrl === "/api/local/session") {
            return handleLocalSession(req, res);
        }
        if (req.method === "POST" && reqUrl === "/api/local/probe") {
            return handleLocalProbe(req, res);
        }

        // Sandbox / VM isolation routes
        if ((req.method === "GET" || req.method === "HEAD") && reqUrl === "/api/sandbox/profiles") {
            return handleSandboxProfiles(req, res);
        }
        if (req.method === "POST" && reqUrl === "/api/sandbox/select") {
            return handleSandboxSelect(req, res);
        }

        // Media & Image Generation
        if ((req.method === "GET" || req.method === "HEAD") && req.url.startsWith("/api/media")) {
            return handleMedia(req, res);
        }
        if (req.method === "POST" && reqUrl === "/api/image/generate") {
            return handleImageGenerate(req, res);
        }
        if (req.method === "GET" && req.url.startsWith("/api/image/status/")) {
            return handleImageStatus(req, res);
        }

        // Filesystem routes (read/write/find/list + SSE live events)
        if ((req.method === "POST" || req.method === "GET") && (reqUrl.startsWith("/api/file/") || reqUrl === "/api/code/grep")) {
            return handleFilesRoute(req, res);
        }

        // History & Unaccepted Changes
        if (reqUrl.startsWith("/api/history/")) {
            return handleHistoryRoute(req, res);
        }

        // Pseudo-Terminal (PTY) routes
        if (req.url.startsWith("/api/pty/")) {
            return handlePtyRoute(req, res);
        }

        // Tasks & Code direct execution
        if (req.url.startsWith("/api/task/") || reqUrl === "/api/code/run" || reqUrl === "/api/python/run") {
            return handleTaskRoute(req, res);
        }

        // Web Search & Fetch
        if (req.method === "POST" && (reqUrl === "/api/search" || reqUrl === "/api/fetch")) {
            return handleSearchRoute(req, res);
        }

        // Embedded Browser Proxy
        if ((req.method === "GET" || req.method === "HEAD" || req.method === "POST") && reqUrl === "/api/browser/proxy") {
            return handleBrowserProxyRoute(req, res);
        }

        // DeepSearch
        if (req.url.startsWith("/api/deepsearch/")) {
            return handleDeepSearchRoute(req, res);
        }

        // Chat & Agent streaming
        if (req.method === "POST" && reqUrl === "/api/chat") {
            return handleChat(req, res);
        }
        if (req.method === "POST" && reqUrl === "/api/agent/stream") {
            return handleAgentStream(req, res);
        }

        // Persistent Chat & Workspace Endpoints
        if (reqUrl.startsWith("/api/chats")) {
            return handleConversationsRoute(req, res);
        }

        // Build Projects & Directory Validation Endpoints
        if (reqUrl === "/api/fs/validate-dir") {
            return handleValidateDirRoute(req, res);
        }
        if (reqUrl.startsWith("/api/build/projects")) {
            return handleBuildProjectsRoute(req, res);
        }
        if (reqUrl.startsWith("/api/build/agent") || reqUrl.startsWith("/api/agent/")) {
            return handleBuildAgentRoute(req, res);
        }

        // MCP (Model Context Protocol) Endpoints
        if (reqUrl.startsWith("/api/mcp")) {
            return handleMcpRoute(req, res);
        }

        // Skills Catalog & Content
        if (reqUrl.startsWith("/api/skills")) {
            return handleSkillsRoute(req, res);
        }

        // WebUI telemetry (utils/logger.js logEvent)
        if (req.method === "POST" && reqUrl === "/api/log") {
            return handleClientLog(req, res);
        }

        // Static assets
        if (req.method === "GET" || req.method === "HEAD") {
            return handleStatic(req, res);
        }

        res.writeHead(404);
        res.end("Not found");
    } catch (err) {
        console.error("[ROUTER ERROR]", req.method, req.url, err);
        if (!res.headersSent) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: err.message || "Internal server error" }));
        } else if (!res.writableEnded) {
            res.end();
        }
    }
}

module.exports = {
    routeRequest
};
