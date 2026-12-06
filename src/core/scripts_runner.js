const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const yaml = require("yaml");
const { getUserHome, getDefaultConfigPath } = require("./config_manager");

const backgroundChildren = new Set();
let exitCleanupRegistered = false;

function registerExitCleanup() {
    if (exitCleanupRegistered) return;
    exitCleanupRegistered = true;
    const cleanup = () => {
        for (const child of backgroundChildren) {
            try {
                if (child && !child.killed) {
                    child.kill("SIGTERM");
                }
            } catch (_) {}
        }
        backgroundChildren.clear();
    };
    process.on("exit", cleanup);
}

function getConfigDir() {
    return path.dirname(getDefaultConfigPath());
}

function detectPlatformTag() {
    const isTermux = Boolean(
        process.env.TERMUX_VERSION ||
        (process.env.PREFIX && process.env.PREFIX.includes("com.termux")) ||
        (process.platform === "linux" && fs.existsSync("/data/data/com.termux"))
    );
    if (isTermux) return "termux";
    if (process.platform === "win32") return "windows";
    if (process.platform === "darwin") return "macos";
    return process.platform; // "linux", etc.
}

function matchesPlatform(platformSpec, currentTag) {
    if (!platformSpec || platformSpec === "all") return true;
    const list = Array.isArray(platformSpec) ? platformSpec : [platformSpec];
    return list.some(p => {
        const norm = String(p || "").trim().toLowerCase();
        if (!norm || norm === "all") return true;
        if (norm === "linux" && currentTag === "termux") return false;
        return norm === currentTag;
    });
}

function applyTemplateVars(str, vars) {
    if (!str || typeof str !== "string") return "";
    return str
        .replace(/\{\{PORT\}\}/g, String(vars.port || ""))
        .replace(/\{\{HOST\}\}/g, String(vars.host || ""))
        .replace(/\{\{URL\}\}/g, String(vars.url || ""))
        .replace(/\{\{WORKSPACE\}\}/g, String(vars.workspace || ""))
        .replace(/\{\{CONFIG_DIR\}\}/g, String(vars.configDir || ""))
        .replace(/\{\{SCRIPTS_DIR\}\}/g, String(vars.scriptsDir || ""));
}

function resolveCwd(rawCwd, vars) {
    if (!rawCwd || !String(rawCwd).trim()) return vars.workspace || process.cwd();
    let expanded = applyTemplateVars(String(rawCwd).trim(), vars);
    if (expanded === "$WORKSPACE") expanded = vars.workspace || process.cwd();
    else if (expanded.startsWith("$WORKSPACE/")) expanded = path.join(vars.workspace || process.cwd(), expanded.slice(11));
    else if (expanded === "~") expanded = getUserHome();
    else if (expanded.startsWith("~/")) expanded = path.join(getUserHome(), expanded.slice(2));
    return path.resolve(vars.configDir, expanded);
}

function resolveScriptCommand(entry, vars) {
    if (entry.command && String(entry.command).trim()) {
        return applyTemplateVars(String(entry.command).trim(), vars);
    }
    if (entry.file && String(entry.file).trim()) {
        const rawFile = applyTemplateVars(String(entry.file).trim(), vars);
        const fullPath = path.isAbsolute(rawFile)
            ? rawFile
            : (fs.existsSync(path.join(vars.scriptsDir, rawFile))
                ? path.join(vars.scriptsDir, rawFile)
                : path.join(vars.configDir, rawFile));
        const ext = path.extname(fullPath).toLowerCase();
        const quoted = `"${fullPath.replace(/"/g, '\\"')}"`;
        if (ext === ".py") return `python3 ${quoted}`;
        if (ext === ".js" || ext === ".mjs") return `node ${quoted}`;
        if (ext === ".sh") return `bash ${quoted}`;
        return quoted;
    }
    return "";
}

function loadScriptsManifest(whenPhase, vars) {
    const configDir = vars.configDir;
    const scriptsDir = vars.scriptsDir;
    const entries = [];

    // 1. Load ~/.MultiAI/scripts.yaml (or .yml)
    const manifestPath = fs.existsSync(path.join(configDir, "scripts.yaml"))
        ? path.join(configDir, "scripts.yaml")
        : (fs.existsSync(path.join(configDir, "scripts.yml")) ? path.join(configDir, "scripts.yml") : null);

    if (manifestPath) {
        try {
            const raw = fs.readFileSync(manifestPath, "utf8");
            const parsed = yaml.parse(raw);
            const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.scripts) ? parsed.scripts : []);
            for (let i = 0; i < list.length; i++) {
                const item = list[i];
                if (!item || typeof item !== "object") continue;
                entries.push({
                    name: item.name || item.file || `script-${i + 1}`,
                    order: typeof item.order === "number" ? item.order : (i + 1) * 10,
                    when: String(item.when || "post_start").toLowerCase(),
                    platform: item.platform || "all",
                    mode: String(item.mode || "sequential").toLowerCase(),
                    enabled: item.enabled !== false,
                    timeout_ms: typeof item.timeout_ms === "number" ? item.timeout_ms : 15000,
                    on_error: String(item.on_error || "continue").toLowerCase(),
                    cleanup_on_exit: Boolean(item.cleanup_on_exit),
                    cwd: item.cwd || "",
                    command: item.command || "",
                    file: item.file || ""
                });
            }
        } catch (err) {
            console.warn(`[Scripts] Failed to parse ${manifestPath}: ${err.message}`);
        }
    }

    // 2. Auto-discover drop-in files in ~/.MultiAI/scripts/ (e.g., 01-setup.sh, 02-helper.py)
    if (fs.existsSync(scriptsDir)) {
        try {
            const referencedFiles = new Set(entries.map(e => path.basename(String(e.file || "")).toLowerCase()).filter(Boolean));
            const dirFiles = fs.readdirSync(scriptsDir).sort();
            for (const fname of dirFiles) {
                if (fname.startsWith(".") || fname.startsWith("_")) continue;
                const ext = path.extname(fname).toLowerCase();
                if (![".sh", ".py", ".js", ".mjs"].includes(ext)) continue;
                if (referencedFiles.has(fname.toLowerCase())) continue;

                const prefixMatch = fname.match(/^(\d+)[_-]/);
                const order = prefixMatch ? parseInt(prefixMatch[1], 10) : 100;
                const when = fname.toLowerCase().includes("pre_start") || fname.toLowerCase().includes("pre-start")
                    ? "pre_start"
                    : "post_start";

                entries.push({
                    name: fname,
                    order,
                    when,
                    platform: "all",
                    mode: "sequential",
                    enabled: true,
                    timeout_ms: 15000,
                    on_error: "continue",
                    cleanup_on_exit: false,
                    cwd: "",
                    command: "",
                    file: fname
                });
            }
        } catch (err) {
            console.warn(`[Scripts] Failed to scan ${scriptsDir}: ${err.message}`);
        }
    }

    const currentTag = detectPlatformTag();
    return entries
        .filter(e => e.enabled && e.when === whenPhase && matchesPlatform(e.platform, currentTag))
        .sort((a, b) => a.order - b.order);
}

function executeSequential(cmd, cwd, name, phaseLabel, timeoutMs) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const child = spawn(cmd, { cwd, shell: true, stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        let errOut = "";

        if (child.stdout) child.stdout.on("data", d => { out += d.toString(); });
        if (child.stderr) child.stderr.on("data", d => { errOut += d.toString(); });

        const timer = timeoutMs > 0 ? setTimeout(() => {
            if (!settled) {
                settled = true;
                try { child.kill("SIGTERM"); } catch (_) {}
                reject(new Error(`Timed out after ${timeoutMs}ms`));
            }
        }, timeoutMs) : null;

        child.on("error", err => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            reject(err);
        });

        child.on("close", code => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            if (out.trim()) console.log(`[${phaseLabel}:${name}] ${out.trim()}`);
            if (code !== 0) {
                const detail = errOut.trim() ? ` (${errOut.trim()})` : "";
                reject(new Error(`Exited with code ${code}${detail}`));
            } else {
                resolve();
            }
        });
    });
}

function executeBackground(cmd, cwd, name, phaseLabel, cleanupOnExit) {
    if (cleanupOnExit) registerExitCleanup();
    const child = spawn(cmd, {
        cwd,
        shell: true,
        detached: !cleanupOnExit,
        stdio: ["ignore", "pipe", "pipe"]
    });
    if (cleanupOnExit) {
        backgroundChildren.add(child);
    } else {
        child.unref();
    }
    if (child.stdout) {
        child.stdout.on("data", d => {
            const s = d.toString().trim();
            if (s) console.log(`[${phaseLabel}:${name}] ${s}`);
        });
    }
    if (child.stderr) {
        child.stderr.on("data", d => {
            const s = d.toString().trim();
            if (s) console.warn(`[${phaseLabel}:${name}] ${s}`);
        });
    }
    child.on("close", () => backgroundChildren.delete(child));
    child.on("error", err => {
        backgroundChildren.delete(child);
        console.warn(`[${phaseLabel}:${name}] Failed to start: ${err.message}`);
    });
}

async function runLifecycleScripts(whenPhase, context = {}) {
    const configDir = getConfigDir();
    const scriptsDir = path.join(configDir, "scripts");
    const hostDisplay = context.host === "0.0.0.0" ? "localhost" : (context.host || "localhost");
    const port = context.port || 8080;
    const vars = {
        port,
        host: hostDisplay,
        url: `http://${hostDisplay}:${port}`,
        workspace: context.workspace || process.cwd(),
        configDir,
        scriptsDir
    };

    const scripts = loadScriptsManifest(whenPhase, vars);
    if (scripts.length === 0) return;

    const phaseLabel = whenPhase === "pre_start" ? "PreStart" : "PostStart";
    for (const entry of scripts) {
        const cmd = resolveScriptCommand(entry, vars);
        if (!cmd) continue;
        const cwd = resolveCwd(entry.cwd, vars);
        console.log(`[${phaseLabel}] (${entry.order}) Running ${entry.name} [${entry.mode}]`);

        if (entry.mode === "background") {
            executeBackground(cmd, cwd, entry.name, phaseLabel, entry.cleanup_on_exit);
            continue;
        }

        try {
            await executeSequential(cmd, cwd, entry.name, phaseLabel, entry.timeout_ms);
        } catch (err) {
            console.warn(`[${phaseLabel}:${entry.name}] ${err.message}`);
            if (entry.on_error === "abort") {
                throw new Error(`[${phaseLabel}] Aborted by script '${entry.name}': ${err.message}`);
            }
        }
    }
}

module.exports = {
    runLifecycleScripts,
    getConfigDir
};
