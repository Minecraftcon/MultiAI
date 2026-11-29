const { logToFile } = require("../utils");

// Client events are small JSON blobs; anything larger is refused so a broken
// page cannot flood the server with log traffic.
const MAX_LOG_BODY_BYTES = 64 * 1024;

/**
 * POST /api/log — receives WebUI telemetry events (see UI/webui/src/utils/logger.js).
 * The client fires and forgets, so this endpoint answers 204 and never lets a bad
 * payload surface as an unhandled rejection on either side.
 */
function handleClientLog(req, res) {
    const chunks = [];
    let size = 0;

    req.on("data", (chunk) => {
        size += chunk.length;
        if (size <= MAX_LOG_BODY_BYTES) chunks.push(chunk);
    });

    req.on("error", () => {
        if (!res.writableEnded) {
            res.writeHead(400);
            res.end();
        }
    });

    req.on("end", () => {
        if (res.writableEnded) return;

        if (size > MAX_LOG_BODY_BYTES) {
            res.writeHead(413, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ ok: false, error: "Log payload too large" }));
        }

        let payload = null;
        try {
            payload = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch (_) {}

        if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ ok: false, error: "Invalid JSON body" }));
        }

        const { tag, ...data } = payload;
        try {
            logToFile(typeof tag === "string" && tag ? tag : "CLIENT_EVENT", data);
        } catch (_) {}

        res.writeHead(204, { "Access-Control-Allow-Origin": "*" });
        res.end();
    });
}

module.exports = { handleClientLog };
