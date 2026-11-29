const fs = require("fs");
const path = require("path");
const os = require("os");
const http = require("http");
const YAML = require("yaml");
const { getConfig, saveConfig } = require("../core/config_manager");
const conversationsManager = require("../core/conversations_manager");
const { getTaskServerTarget } = require("../core/sandbox_manager");

function getUserHome() {
    if (process.env.MULTIAI_HOME && fs.existsSync(process.env.MULTIAI_HOME)) {
        return process.env.MULTIAI_HOME;
    }
    const termuxHome = "/data/data/com.termux/files/home";
    if (process.env.TERMUX_VERSION || process.platform === "android" || fs.existsSync(termuxHome)) {
        if (process.env.HOME && process.env.HOME.includes("/files/home") && fs.existsSync(process.env.HOME)) {
            return process.env.HOME;
        }
        if (fs.existsSync(termuxHome)) {
            return termuxHome;
        }
        const altTermuxHome = "/data/user/0/com.termux/files/home";
        if (fs.existsSync(altTermuxHome)) {
            return altTermuxHome;
        }
        if (process.env.TERMUX_VERSION) {
            return termuxHome;
        }
    }
    const envHome = process.env.HOME;
    if (envHome && envHome !== "/" && envHome !== "/data" && envHome !== "/data/user/0/com.termux" && fs.existsSync(envHome)) {
        return envHome;
    }
    return os.homedir();
}

function getUserStorageDir() {
    const home = getUserHome();
    const multiaiDir = path.join(home, ".MultiAI");
    if (!fs.existsSync(multiaiDir)) {
        try { fs.mkdirSync(multiaiDir, { recursive: true }); } catch (_) {}
    }
    return multiaiDir;
}

function getEnvKey(keyName) {
    if (!keyName) return null;
    if (process.env[keyName]) return process.env[keyName];
    const aliases = [keyName];
    if (keyName === "TOKENHARBOR_API_KEY") aliases.push("TOKENHARBOUR_API_KEY");
    if (keyName === "TOKENHARBOUR_API_KEY") aliases.push("TOKENHARBOR_API_KEY");
    if (keyName === "LOGFLARE_API_KEY") aliases.push("LOGFARE_API_KEY");
    if (keyName === "LOGFARE_API_KEY") aliases.push("LOGFLARE_API_KEY");
    if (keyName === "EXPLABS_API_KEY") aliases.push("EXPERIENTIALLABS_API_KEY", "EXPRESSLABS_API_KEY");
    if (keyName === "EXPERIENTIALLABS_API_KEY") aliases.push("EXPLABS_API_KEY", "EXPRESSLABS_API_KEY");
    if (keyName === "EXPRESSLABS_API_KEY") aliases.push("EXPLABS_API_KEY", "EXPERIENTIALLABS_API_KEY");

    for (const k of aliases) {
        if (process.env[k]) return process.env[k];
    }
    try {
        const bashrcPath = path.join(getUserHome(), ".bashrc");
        if (fs.existsSync(bashrcPath)) {
            const content = fs.readFileSync(bashrcPath, "utf8");
            for (const k of aliases) {
                const match = content.match(new RegExp(`export\\s+${k}=["']?([^"'\\r\\n]+)["']?`));
                if (match && match[1]) {
                    process.env[k] = match[1].trim();
                    return process.env[k];
                }
            }
        }
    } catch (_) {}
    return null;
}

function loadModelsConfig() {
    try {
        if (process.env.MULTIAI_MODELS_PATH && fs.existsSync(process.env.MULTIAI_MODELS_PATH)) {
            const fileContent = fs.readFileSync(process.env.MULTIAI_MODELS_PATH, "utf8");
            return parseModelsYaml(fileContent) || { providers: {} };
        }
        const userDir = getUserStorageDir();
        const userYamlPath = path.join(userDir, "models.yaml");
        const repoYamlPath = path.join(__dirname, "../..", "models.yaml");

        // Auto-install to ~/.MultiAI/models.yaml if not present
        if (!fs.existsSync(userYamlPath) && fs.existsSync(repoYamlPath)) {
            try {
                if (!fs.existsSync(userDir)) fs.mkdirSync(userDir, { recursive: true });
                fs.copyFileSync(repoYamlPath, userYamlPath);
            } catch (_) {}
        }

        const yamlPath = fs.existsSync(userYamlPath) ? userYamlPath : repoYamlPath;
        if (fs.existsSync(yamlPath)) {
            const fileContent = fs.readFileSync(yamlPath, "utf8");
            return parseModelsYaml(fileContent) || { providers: {} };
        }
    } catch (e) {
        console.error("[MODELS] Error loading models.yaml:", e.message);
    }
    return { providers: {} };
}

/**
 * Parses models.yaml with tab-to-space normalization to avoid the most common
 * YAML sensitivity issue (tabs are forbidden for indentation in YAML).
 * Falls back gracefully with a clear error if parsing still fails.
 */
function parseModelsYaml(content) {
    // Normalize tabs to 2 spaces — the most common cause of YAML parse failures
    // (YAML forbids tabs for indentation)
    const normalized = content.replace(/\t/g, "  ");
    try {
        return YAML.parse(normalized);
    } catch (e) {
        console.error("[MODELS] YAML parse error:", e.message);
        console.error("[MODELS] Tip: YAML forbids tabs for indentation. Use spaces instead.");
        return null;
    }
}

function getModelDefaultContext(modelId, providerType) {
    const m = String(modelId || "").toLowerCase();
    const p = String(providerType || "").toLowerCase();
    if (p.includes("gemini") || m.includes("gemini")) return 1000000;
    if (m.includes("claude")) return 200000;
    if (m.includes("1m") || m.includes("1000k") || m.includes("v4.1")) return 1000000;
    if (m.includes("codestral")) return 32000;
    if (m.includes("glm-4.5")) return 55000;
    if (m.includes("glm-4") || m.includes("glm-5")) return 110000;
    if (m.includes("o1") || m.includes("o3")) return 200000;
    if (m.includes("gpt-4o") || m.includes("gpt-4") || m.includes("deepseek") || m.includes("qwen") || m.includes("llama") || m.includes("gemma") || m.includes("command-r")) return 128000;
    return 128000;
}

function getSystemInfo() {
    const platform = os.platform();
    const isTermux = Boolean(
        process.env.TERMUX_VERSION ||
        process.env.PREFIX?.includes("com.termux") ||
        (platform === "linux" && fs.existsSync("/data/data/com.termux"))
    );
    const isWindows = platform === "win32";
    const isMac = platform === "darwin";
    const isLinux = platform === "linux" && !isTermux;

    let osName = "Unknown";
    let shellName = "sh";
    let instructions = [];

    if (isWindows) {
        osName = `Windows (${os.type()} ${os.release()})`;
        shellName = "cmd.exe (Command Prompt) / PowerShell";
        instructions = [
            "Operating system is WINDOWS. Terminal executes via cmd.exe by default.",
            "Use native Windows commands instead of Unix commands:",
            "  - Directory listing: 'dir' or 'dir /b' (not 'ls')",
            "  - File viewing: 'type <filename>' (not 'cat')",
            "  - Find executable / command path: 'where <name>' (not 'which')",
            "  - Search in file text: 'findstr /s /i \"pattern\" *' (not 'grep')",
            "  - Print current directory: 'cd' with no arguments (not 'pwd')",
            "  - Copy / Move: 'copy' and 'move' (not 'cp' / 'mv')",
            "  - Delete: 'del /f /q <file>' and 'rmdir /s /q <dir>' (not 'rm -rf')",
            "  - Environment variables: '%VAR%' (e.g. %USERPROFILE%, %TEMP%, %PATH%)",
            "Command chaining with '&&' and '||' works in cmd.exe.",
            "To execute PowerShell commands, use: powershell -NoProfile -Command \"<cmd>\"",
            "File paths use backslashes '\\' or forward slashes '/'. Avoid Unix-only binaries unless installed.",
            "NOTE: Any 'com.termux' directory name in the file path is solely a folder on the Windows filesystem (an export); you are running directly on native Windows."
        ];
    } else if (isTermux) {
        osName = `Android Termux (${os.arch()})`;
        shellName = "bash / sh (Termux)";
        instructions = [
            "Operating system is ANDROID running inside a TERMUX environment.",
            "Shell is standard Bash/sh.",
            "Package management: use 'pkg install <pkg>' or 'apt install <pkg>'.",
            "Termux home is /data/data/com.termux/files/home.",
            "Storage access: /sdcard or ~/storage (if permissions granted).",
            "Use standard Unix commands: ls, cat, grep, pwd, curl, find, etc.",
            "Hardware is mobile ARM; conserve memory and avoid heavy build loops."
        ];
    } else if (isMac) {
        osName = `macOS (${os.release()}, ${os.arch()})`;
        shellName = "zsh / bash";
        instructions = [
            "Operating system is macOS (Darwin).",
            "Shell is zsh/bash. Standard BSD Unix tools available: ls, cat, grep, curl, open, etc.",
            "Package manager is typically Homebrew ('brew')."
        ];
    } else if (isLinux) {
        osName = `Linux (${os.release()}, ${os.arch()})`;
        shellName = "bash / sh";
        instructions = [
            "Operating system is Linux.",
            "Shell is Bash/sh. Use standard GNU/Linux commands: ls, cat, grep, pwd, which, curl, etc.",
            "Package manager: apt, dnf, pacman, etc. depending on distro."
        ];
    }

    return {
        platform,
        osName,
        arch: os.arch(),
        shellName,
        hostname: os.hostname(),
        username: os.userInfo ? os.userInfo().username : "user",
        homedir: os.homedir(),
        cwd: process.cwd(),
        workspaceDir: process.cwd(),
        storageRoot: conversationsManager.getStorageRoot(),
        conversationsRoot: conversationsManager.getConversationsRoot(),
        isTermux,
        isWindows,
        isMac,
        isLinux,
        instructions
    };
}

const appConfig = getConfig();
const LOG_FILE = appConfig.General?.LogFile 
    ? (path.isAbsolute(appConfig.General.LogFile) ? appConfig.General.LogFile : path.join(__dirname, "../..", appConfig.General.LogFile))
    : path.join(__dirname, "../..", "logs.txt");

try {
    fs.writeFileSync(LOG_FILE, `--- log started ${new Date().toISOString()} ---\n`);
} catch (_) {}

function logToFile(tag, data) {
    const cfg = getConfig();
    const entry = {
        ...(cfg.General?.RecordDate !== false ? { timestamp: new Date().toISOString() } : {}),
        tag,
        ...data
    };
    fs.appendFile(LOG_FILE, JSON.stringify(entry) + "\n", (err) => {
        if (err) console.error("[LOG WRITE ERROR]", err);
    });
}

function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return "0 B";
    const k = 1024;
    const sizes = ["B", "KB", "MB", "GB"];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + " " + sizes[i];
}

function getMimeType(ext) {
    const map = {
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".webp": "image/webp",
        ".gif": "image/gif",
        ".svg": "image/svg+xml",
        ".bmp": "image/bmp",
        ".ico": "image/x-icon",
        ".avif": "image/avif",
        ".tif": "image/tiff",
        ".tiff": "image/tiff",
        ".pdf": "application/pdf",
        ".json": "application/json",
        ".txt": "text/plain",
        ".md": "text/markdown",
        ".js": "text/javascript",
        ".mjs": "text/javascript",
        ".cjs": "text/javascript",
        ".ts": "text/typescript",
        ".tsx": "text/typescript",
        ".html": "text/html",
        ".htm": "text/html",
        ".css": "text/css",
        ".woff2": "font/woff2",
        ".woff": "font/woff",
        ".ttf": "font/ttf",
        ".otf": "font/otf",
        ".eot": "application/vnd.ms-fontobject",
        ".mp4": "video/mp4",
        ".webm": "video/webm",
        ".ogv": "video/ogg",
        ".ogg": "video/ogg",
        ".mov": "video/quicktime",
        ".m4v": "video/x-m4v",
        ".mkv": "video/x-matroska",
        ".avi": "video/x-msvideo",
        ".mpg": "video/mpeg",
        ".mpeg": "video/mpeg",
        ".wmv": "video/x-ms-wmv",
        ".flv": "video/x-flv",
        ".3gp": "video/3gpp",
        ".3gpp": "video/3gpp",
        ".m2ts": "video/mp2t",
        ".mts": "video/mp2t",
        ".mp3": "audio/mpeg",
        ".wav": "audio/wav",
        ".oga": "audio/ogg",
        ".m4a": "audio/mp4",
        ".aac": "audio/aac",
        ".flac": "audio/flac",
        ".wma": "audio/x-ms-wma",
        ".opus": "audio/opus",
        ".weba": "audio/webm"
    };
    return map[(ext || "").toLowerCase()] || "application/octet-stream";
}

function getChatWorkspace(chatId) {
    if (chatId) {
        try {
            const projContext = conversationsManager.findProjectForChat?.(chatId);
            if (projContext && projContext.workspace) {
                return {
                    workspace: projContext.workspace,
                    project: projContext.project,
                    isProject: true
                };
            }
            return {
                workspace: conversationsManager.ensureChatWorkspace(chatId),
                project: null,
                isProject: false
            };
        } catch (_) {}
    }
    return null;
}

function getChatScratchDir(chatId) {
    const wsContext = getChatWorkspace(chatId);
    if (wsContext && wsContext.workspace && wsContext.workspace.scratchDir) {
        return wsContext.workspace.scratchDir;
    }
    return path.join(conversationsManager.getStorageRoot(), "scratch");
}

function getChatArtifactsDir(chatId) {
    const wsContext = getChatWorkspace(chatId);
    if (wsContext && wsContext.workspace && wsContext.workspace.artifactsDir) {
        return wsContext.workspace.artifactsDir;
    }
    return path.join(conversationsManager.getStorageRoot(), "artifacts");
}

function tryTrimmedSegmentsCandidate(baseDir, rel) {
    if (!rel) return null;
    const trimmedRel = rel.split(/[/\\]+/).map(s => s.trim()).filter(Boolean).join(path.sep);
    if (trimmedRel !== rel) {
        const candidate = path.resolve(baseDir, trimmedRel);
        if (fs.existsSync(candidate) && (candidate.startsWith(baseDir + path.sep) || candidate === baseDir)) {
            return candidate;
        }
    }
    return null;
}

function formatFileNotFoundError(rawPath, targetPath) {
    const dir = targetPath ? path.dirname(targetPath) : "";
    let suggestion = "";
    if (dir && fs.existsSync(dir)) {
        try {
            const entries = fs.readdirSync(dir).filter(e => !e.startsWith("."));
            const targetBase = path.basename(targetPath).toLowerCase();
            const targetStem = path.basename(targetBase, path.extname(targetBase));

            let bestMatch = null;
            let bestScore = -1;
            for (const c of entries) {
                const cl = c.toLowerCase();
                const cStem = path.basename(cl, path.extname(cl));
                if (cl === targetBase) {
                    bestMatch = c;
                    break;
                }
                if (cl.includes(targetBase) || targetBase.includes(cl) || cStem.includes(targetStem) || targetStem.includes(cStem)) {
                    const score = 100 - Math.abs(cl.length - targetBase.length);
                    if (score > bestScore) {
                        bestScore = score;
                        bestMatch = c;
                    }
                }
            }

            if (bestMatch) {
                suggestion = ` Did you mean '${bestMatch}'? (Directory '${path.basename(dir)}' contains: ${entries.slice(0, 8).join(", ")})`;
            } else if (entries.length > 0) {
                suggestion = ` (Directory '${path.basename(dir)}' contains: ${entries.slice(0, 8).join(", ")})`;
            }
        } catch (_) {}
    }
    return new Error(`File not found: ${rawPath}.${suggestion}`);
}

function normalizeServerUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return "";
    let url = rawUrl.trim();
    url = url.replace(/^['"]+|['"]+$/g, "");
    if (!url) return "";

    // If scheme is missing, intelligently prepend https:// or http://
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(url)) {
        if (/trycloudflare\.com|ngrok|loca\.lt|hf\.space|runpod\.net|\.app$|\.dev$|\.org$|\.io$/i.test(url) && !/:\d+/.test(url)) {
            url = "https://" + url;
        } else {
            url = "http://" + url;
        }
    }

    try {
        const parsed = new URL(url);
        let pathname = parsed.pathname.replace(/\/+$/, "");

        const suffixesToStrip = [
            "/v1/chat/completions",
            "/chat/completions",
            "/v1/models",
            "/api/v1/model",
            "/api/v1/chat/completions",
            "/api/v1/generate",
            "/api/v1",
            "/v1",
            "/api/tags",
            "/api/chat"
        ];

        for (const suffix of suffixesToStrip) {
            if (pathname.endsWith(suffix)) {
                pathname = pathname.slice(0, -suffix.length);
                break;
            }
        }

        parsed.pathname = pathname;
        return parsed.origin + (parsed.pathname === "/" ? "" : parsed.pathname);
    } catch (_) {
        return url.replace(/\/+$/, "");
    }
}

function resolveSafePath(inputPath, chatId) {
    const raw = String(inputPath || "").trim();
    if (!raw) throw new Error("Path parameter is empty or missing");

    let processed = raw;
    const homedir = os.homedir();

    // Expand ~ / ~/... to home directory
    if (processed === "~" || processed.startsWith("~/") || processed.startsWith("~\\")) {
        processed = path.join(homedir, processed.slice(1));
    }

    // Expand sanitized [USER] placeholders back to actual user's home directory
    // e.g. /home/[USER]/foo -> /home/<user>/foo, /Users/[USER]/foo -> /Users/<user>/foo, C:\Users\[USER]\foo -> C:\Users\<user>\foo
    if (processed.includes("[USER]")) {
        processed = processed
            .replace(/^\/home\/\[USER\](?=[\\/]|$)/i, homedir)
            .replace(/^\/Users\/\[USER\](?=[\\/]|$)/i, homedir)
            .replace(/^[a-zA-Z]:\\Users\\\[USER\](?=[\\/]|$)/i, homedir)
            .replace(/^\[USER\](?=[\\/]|$)/i, homedir);
    }

    const isScratch = processed === "$SCRATCH" || 
                      processed === "${SCRATCH}" || 
                      processed.startsWith("$SCRATCH/") || 
                      processed.startsWith("${SCRATCH}/") ||
                      processed.startsWith("$SCRATCH\\") || 
                      processed.startsWith("${SCRATCH}\\");

    if (isScratch) {
        let rel = processed;
        if (rel.startsWith("$SCRATCH/")) rel = rel.slice(9);
        else if (rel.startsWith("${SCRATCH}/")) rel = rel.slice(11);
        else if (rel.startsWith("$SCRATCH\\")) rel = rel.slice(9);
        else if (rel.startsWith("${SCRATCH}\\")) rel = rel.slice(11);
        else if (rel === "$SCRATCH" || rel === "${SCRATCH}") rel = "";
        rel = rel.replace(/^[/\\]+/, "");

        const scratchDir = getChatScratchDir(chatId);
        if (!fs.existsSync(scratchDir)) {
            fs.mkdirSync(scratchDir, { recursive: true });
        }
        const resolved = rel ? path.resolve(scratchDir, rel) : scratchDir;
        if (rel && !resolved.startsWith(scratchDir + path.sep) && resolved !== scratchDir) {
            throw new Error("Path traversal outside scratch directory is prohibited");
        }
        if (!fs.existsSync(resolved) && rel) {
            const trimmedCandidate = tryTrimmedSegmentsCandidate(scratchDir, rel);
            if (trimmedCandidate) return trimmedCandidate;
        }
        return resolved;
    }

    const isArtifacts = processed === "$ARTIFACTS" || 
                        processed === "${ARTIFACTS}" || 
                        processed.startsWith("$ARTIFACTS/") || 
                        processed.startsWith("${ARTIFACTS}/") ||
                        processed.startsWith("$ARTIFACTS\\") || 
                        processed.startsWith("${ARTIFACTS}\\");

    if (isArtifacts) {
        let rel = processed;
        if (rel.startsWith("$ARTIFACTS/")) rel = rel.slice(11);
        else if (rel.startsWith("${ARTIFACTS}/")) rel = rel.slice(13);
        else if (rel.startsWith("$ARTIFACTS\\")) rel = rel.slice(11);
        else if (rel.startsWith("${ARTIFACTS}\\")) rel = rel.slice(13);
        else if (rel === "$ARTIFACTS" || rel === "${ARTIFACTS}") rel = "";
        rel = rel.replace(/^[/\\]+/, "");

        const artifactsDir = getChatArtifactsDir(chatId);
        if (!fs.existsSync(artifactsDir)) {
            fs.mkdirSync(artifactsDir, { recursive: true });
        }
        const resolved = rel ? path.resolve(artifactsDir, rel) : artifactsDir;
        if (rel && !resolved.startsWith(artifactsDir + path.sep) && resolved !== artifactsDir) {
            throw new Error("Path traversal outside artifacts directory is prohibited");
        }
        if (!fs.existsSync(resolved) && rel) {
            const trimmedCandidate = tryTrimmedSegmentsCandidate(artifactsDir, rel);
            if (trimmedCandidate) return trimmedCandidate;
        }
        return resolved;
    }

    // Also support 'scratch' or 'scratch/...' and 'artifacts' or 'artifacts/...' shorthand
    const normLower = processed.replace(/\\/g, "/").toLowerCase();
    if (normLower === "scratch" || normLower.startsWith("scratch/") || normLower.startsWith("./scratch/")) {
        let rel = processed.replace(/^\.\//, "");
        if (rel.toLowerCase() === "scratch") rel = "";
        else if (rel.toLowerCase().startsWith("scratch/")) rel = rel.slice(8);
        const scratchDir = getChatScratchDir(chatId);
        if (!fs.existsSync(scratchDir)) {
            fs.mkdirSync(scratchDir, { recursive: true });
        }
        const resolved = rel ? path.resolve(scratchDir, rel) : scratchDir;
        if (rel && !resolved.startsWith(scratchDir + path.sep) && resolved !== scratchDir) {
            throw new Error("Path traversal outside scratch directory is prohibited");
        }
        if (!fs.existsSync(resolved) && rel) {
            const trimmedCandidate = tryTrimmedSegmentsCandidate(scratchDir, rel);
            if (trimmedCandidate) return trimmedCandidate;
        }
        return resolved;
    }

    if (normLower === "artifacts" || normLower.startsWith("artifacts/") || normLower.startsWith("./artifacts/")) {
        let rel = processed.replace(/^\.\//, "");
        if (rel.toLowerCase() === "artifacts") rel = "";
        else if (rel.toLowerCase().startsWith("artifacts/")) rel = rel.slice(10);
        const artifactsDir = getChatArtifactsDir(chatId);
        if (!fs.existsSync(artifactsDir)) {
            fs.mkdirSync(artifactsDir, { recursive: true });
        }
        const resolved = rel ? path.resolve(artifactsDir, rel) : artifactsDir;
        if (rel && !resolved.startsWith(artifactsDir + path.sep) && resolved !== artifactsDir) {
            throw new Error("Path traversal outside artifacts directory is prohibited");
        }
        if (!fs.existsSync(resolved) && rel) {
            const trimmedCandidate = tryTrimmedSegmentsCandidate(artifactsDir, rel);
            if (trimmedCandidate) return trimmedCandidate;
        }
        return resolved;
    }

    let baseDir = process.cwd();
    if (chatId) {
        const wsContext = getChatWorkspace(chatId);
        if (wsContext && wsContext.project && wsContext.project.rootPath) {
            baseDir = wsContext.project.rootPath;
        }
    }

    const resolved = path.isAbsolute(processed) ? path.normalize(processed) : path.resolve(baseDir, processed);
    if (!fs.existsSync(resolved)) {
        const trimmedCandidate = tryTrimmedSegmentsCandidate(baseDir, processed);
        if (trimmedCandidate) return trimmedCandidate;

        if (chatId) {
            const scratchDir = getChatScratchDir(chatId);
            const scratchCandidate = path.resolve(scratchDir, processed);
            if (fs.existsSync(scratchCandidate)) return scratchCandidate;
            const scratchTrimmed = tryTrimmedSegmentsCandidate(scratchDir, processed);
            if (scratchTrimmed) return scratchTrimmed;

            const artifactsDir = getChatArtifactsDir(chatId);
            const artifactCandidate = path.resolve(artifactsDir, processed);
            if (fs.existsSync(artifactCandidate)) return artifactCandidate;
            const artifactTrimmed = tryTrimmedSegmentsCandidate(artifactsDir, processed);
            if (artifactTrimmed) return artifactTrimmed;
        }
    }

    return resolved;
}

function postJSON(portOrUrl, reqPath, data, timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
        let hostname = "127.0.0.1";
        let port = 8080;
        let pth = reqPath;
        let payload = data;
        let timeout = timeoutMs;
        let socketPath = null;

        if (portOrUrl === 5000 || portOrUrl === "5000" || portOrUrl === "task_server") {
            const target = getTaskServerTarget();
            if (target.socketPath) {
                socketPath = target.socketPath;
            } else {
                hostname = target.hostname || "127.0.0.1";
                port = target.port || 5000;
            }
        } else if (typeof portOrUrl === "object" && portOrUrl !== null) {
            if (portOrUrl.socketPath) {
                socketPath = portOrUrl.socketPath;
            } else {
                hostname = portOrUrl.hostname || hostname;
                port = portOrUrl.port || port;
            }
        } else if (typeof portOrUrl === "string" && (portOrUrl.startsWith("http://") || portOrUrl.startsWith("https://"))) {
            try {
                const u = new URL(portOrUrl);
                hostname = u.hostname || "127.0.0.1";
                port = parseInt(u.port, 10) || (u.protocol === "https:" ? 443 : 80);
                pth = u.pathname + (u.search || "");
                payload = reqPath; // 2nd argument was data
                timeout = typeof data === "number" ? data : timeoutMs;
            } catch (_) {
                pth = portOrUrl;
            }
        } else {
            port = portOrUrl;
        }

        const body = JSON.stringify(payload);
        const reqOptions = {
            path: pth,
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(body)
            },
            timeout
        };

        if (socketPath) {
            reqOptions.socketPath = socketPath;
        } else {
            reqOptions.hostname = hostname;
            reqOptions.port = port;
        }

        const req = http.request(reqOptions, (res) => {
            let respBody = "";
            res.on("data", chunk => { respBody += chunk; });
            res.on("end", () => {
                try {
                    const json = JSON.parse(respBody || "{}");
                    if (res.statusCode >= 200 && res.statusCode < 300) {
                        resolve(json);
                    } else {
                        reject(new Error(json.error || `HTTP ${res.statusCode}`));
                    }
                } catch (e) {
                    reject(e);
                }
            });
        });
        req.on("error", reject);
        req.on("timeout", () => {
            req.destroy(new Error("Request timed out"));
        });
        req.write(body);
        req.end();
    });
}

function sendJSON(res, status, data) {
    const body = JSON.stringify(data);
    res.writeHead(status, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
        "Access-Control-Allow-Origin": "*"
    });
    res.end(body);
}

module.exports = {
    getUserHome,
    getUserStorageDir,
    getEnvKey,
    loadModelsConfig,
    getModelDefaultContext,
    getSystemInfo,
    logToFile,
    formatBytes,
    getMimeType,
    getChatWorkspace,
    getChatScratchDir,
    getChatArtifactsDir,
    resolveSafePath,
    formatFileNotFoundError,
    normalizeServerUrl,
    postJSON,
    sendJSON
};
