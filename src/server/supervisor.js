const fs = require("fs");
const path = require("path");
const { spawn, execSync } = require("child_process");
const {
    loadSandboxConfig,
    getResolvedProfileId,
    verifyProfileEnvironment,
    resolveCommandTemplate,
    getSandboxShieldArgs,
    getTaskServerSocketPath,
    getTaskServerIpcType,
    getStorageDir,
    DIRECT_PROFILE
} = require("../core/sandbox_manager");

let taskProcess = null;
let isShuttingDown = false;
let isStarting = false;
let respawnTimer = null;
let activeSandboxProfileId = null;

/**
 * Forcefully terminates a child process and its entire descendant tree (process group).
 * Essential for sandboxes (bwrap/proot/docker) spawned via /bin/sh -c so child daemons aren't orphaned.
 */
function killProcessTree(proc, signal = "SIGTERM") {
    if (!proc || !proc.pid) return;
    try {
        if (process.platform !== "win32") {
            try {
                // Negative PID targets the entire process group
                process.kill(-proc.pid, signal);
            } catch (e) {
                if (e.code !== "ESRCH") {
                    try { proc.kill(signal); } catch (_) {}
                }
            }
        } else {
            execSync(`taskkill /PID ${proc.pid} /T /F`, { stdio: "ignore" });
        }
    } catch (_) {}
}

/**
 * Checks if the target task port or socket is held by an orphaned or stale process and frees it.
 */
function freePort(port) {
    try {
        const sockPath = getTaskServerSocketPath();
        if (process.platform !== "win32") {
            try {
                const out = execSync(`lsof -t ${sockPath} 2>/dev/null`, { encoding: "utf8" });
                const pids = out.trim().split(/\s+/).filter(Boolean);
                for (const pidStr of pids) {
                    const pid = parseInt(pidStr, 10);
                    if (pid && pid !== process.pid) {
                        try { process.kill(pid, "SIGKILL"); } catch (_) {}
                    }
                }
            } catch (_) {}
        }
        if (fs.existsSync(sockPath)) {
            fs.unlinkSync(sockPath);
        }
    } catch (_) {}

    const p = String(port || 5000);
    if (process.platform === "win32") {
        try {
            const out = execSync(`netstat -ano | findstr :${p}`, { encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] });
            const lines = out.trim().split("\n");
            for (const line of lines) {
                const parts = line.trim().split(/\s+/);
                const pid = parts[parts.length - 1];
                if (pid && pid !== "0" && pid !== String(process.pid)) {
                    execSync(`taskkill /PID ${pid} /F`, { stdio: "ignore" });
                }
            }
        } catch (_) {}
    } else {
        try {
            const out = execSync(`lsof -ti :${p} 2>/dev/null || fuser ${p}/tcp 2>/dev/null`, { encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] });
            const pids = out.trim().split(/\s+/).filter(Boolean);
            for (const pidStr of pids) {
                const pid = parseInt(pidStr, 10);
                if (pid && pid !== process.pid) {
                    try { process.kill(pid, "SIGKILL"); } catch (_) {}
                }
            }
        } catch (_) {}
    }
}

/**
 * Resolves the configured task daemon engine ('node' or 'go').
 * Precedence:
 * 1. CLI flags: --task-daemon=node|go, --daemon=node|go, --node-daemon, --go-daemon
 * 2. Environment variable: MULTIAI_TASK_DAEMON=node|go|golang
 * 3. Sandbox config (~/.MultiAI/vm_conf.json) task_daemon property
 * 4. User configuration file (config.ini) [Agent] TaskDaemon = node|go
 * 5. Default: "node"
 */
function getTaskDaemonEngine() {
    const argv = process.argv || [];
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--task-daemon" && argv[i + 1]) {
            const val = argv[i + 1].trim().toLowerCase();
            return val === "golang" ? "go" : (val === "python" ? "node" : val);
        }
        if (arg.startsWith("--task-daemon=")) {
            const val = arg.split("=")[1].trim().toLowerCase();
            return val === "golang" ? "go" : (val === "python" ? "node" : val);
        }
        if (arg === "--daemon" && argv[i + 1]) {
            const val = argv[i + 1].trim().toLowerCase();
            return val === "golang" ? "go" : (val === "python" ? "node" : val);
        }
        if (arg.startsWith("--daemon=")) {
            const val = arg.split("=")[1].trim().toLowerCase();
            return val === "golang" ? "go" : (val === "python" ? "node" : val);
        }
        if (arg === "--go-daemon" || arg === "--go") {
            return "go";
        }
        if (arg === "--node-daemon" || arg === "--node") {
            return "node";
        }
    }

    if (process.env.MULTIAI_TASK_DAEMON) {
        const envVal = process.env.MULTIAI_TASK_DAEMON.trim().toLowerCase();
        if (envVal === "golang") return "go";
        if (envVal === "python") return "node";
        return envVal;
    }

    try {
        const sbConfig = loadSandboxConfig();
        if (sbConfig && sbConfig.task_daemon) {
            const val = String(sbConfig.task_daemon).trim().toLowerCase();
            if (val === "golang") return "go";
            if (val === "go") return "go";
            return "node";
        }
    } catch (_) {}

    try {
        const { getConfig } = require("../core/config_manager");
        const cfg = getConfig();
        if (cfg) {
            const raw = (cfg.Agent && (cfg.Agent.TaskServer || cfg.Agent.TaskDaemon)) ||
                        (cfg.General && (cfg.General.TaskServer || cfg.General.TaskDaemon));
            if (raw) {
                const cfgVal = String(raw).trim().toLowerCase();
                if (cfgVal === "golang") return "go";
                if (cfgVal === "go") return "go";
                return "node";
            }
        }
    } catch (_) {}

    return "node";
}

function restartTaskServer() {
    if (respawnTimer) {
        clearTimeout(respawnTimer);
        respawnTimer = null;
    }

    if (taskProcess && !taskProcess.killed) {
        console.log(`[PROCESS] Terminating running task daemon (PID: ${taskProcess.pid}) for restart...`);
        taskProcess.removeAllListeners("close");
        killProcessTree(taskProcess, "SIGTERM");
        taskProcess = null;
    }

    // Allow process tree 250ms to exit gracefully, then clear port and start
    setTimeout(() => {
        const taskPort = process.env.TASK_PORT || 5000;
        freePort(taskPort);
        startTaskServer();
    }, 250);
}

function startTaskServer() {
    if (isShuttingDown || isStarting) return;
    isStarting = true;

    if (respawnTimer) {
        clearTimeout(respawnTimer);
        respawnTimer = null;
    }

    const taskPort = process.env.TASK_PORT || 5000;
    // Ensure port is not blocked before spawning
    freePort(taskPort);

    const repoRoot = path.join(__dirname, "../..");
    const taskScript = path.join(repoRoot, "daemon", "node", "server.js");
    const dataDir = getStorageDir();

    const config = loadSandboxConfig();
    const resolvedId = getResolvedProfileId(config);
    activeSandboxProfileId = resolvedId;
    const profile = (config.profiles && config.profiles[resolvedId]) || DIRECT_PROFILE;
    const ipcType = getTaskServerIpcType(config);
    const socketPath = getTaskServerSocketPath();

    // Determine task daemon engine (node or go)
    let engine = getTaskDaemonEngine();
    let goBinaryName = process.platform === "win32" ? "task_daemon.exe" : "task_daemon";
    if (process.platform === "darwin") {
        if (process.arch === "arm64" && (fs.existsSync(path.join(repoRoot, "daemon", "bin", "task_daemon_darwin_arm64")) || fs.existsSync(path.join(repoRoot, "bin", "task_daemon_darwin_arm64")))) {
            goBinaryName = "task_daemon_darwin_arm64";
        }
    } else if (process.platform !== "win32") {
        if (process.arch === "arm64") {
            const hasArm64 = fs.existsSync(path.join(repoRoot, "daemon", "bin", "task_daemon_arm64")) || fs.existsSync(path.join(repoRoot, "bin", "task_daemon_arm64"));
            const hasAndroidArm64 = fs.existsSync(path.join(repoRoot, "daemon", "bin", "task_daemon_android_arm64")) || fs.existsSync(path.join(repoRoot, "bin", "task_daemon_android_arm64"));
            if (hasAndroidArm64 && !hasArm64) {
                goBinaryName = "task_daemon_android_arm64";
            } else {
                goBinaryName = "task_daemon_arm64";
            }
        } else if (process.arch === "arm") {
            goBinaryName = "task_daemon_armv7l";
        }
    }
    const daemonBinPath = path.join(repoRoot, "daemon", "bin", goBinaryName);
    const legacyBinPath = path.join(repoRoot, "bin", goBinaryName);
    const goBinaryPath = fs.existsSync(daemonBinPath) ? daemonBinPath : legacyBinPath;

    if (engine === "go") {
        if (!fs.existsSync(goBinaryPath)) {
            console.warn(`[TASK DAEMON WARNING] Go daemon binary not found at ${goBinaryPath}.`);
            console.warn(`[TASK DAEMON WARNING] Run 'npm run build:daemon' to compile it. Falling back to Node.js task daemon.`);
            engine = "node";
        }
    }

    const daemonLabel = engine === "go" ? "Go task daemon" : "Node.js task daemon";

    // Fail immediately if sandboxing is enabled but container or binary is missing
    if (config.enabled && profile.mode !== "direct") {
        const check = verifyProfileEnvironment(profile);
        if (!check.ok) {
            console.error("\n" + "=".repeat(64));
            console.error(`[SANDBOX ERROR] Startup aborted: Sandbox '${profile.id}' (${profile.name}) is not usable.`);
            console.error(`  • Detail: ${check.reason}`);
            if (check.help) {
                console.error(`  • Solution: ${check.help}`);
            }
            console.error("\n[ACTION REQUIRED]");
            console.error("  Sandboxing is currently ENABLED, but the container or binary is missing.");
            console.error("  MultiAI startup will NOT continue in a broken container state.");
            console.error("  To start MultiAI, either set up the container or disable sandboxing manually:");
            console.error("    1. Disable sandboxing: edit ~/.MultiAI/vm_conf.json and set \"enabled\": false");
            console.error("    2. Or start once without sandboxing: MULTIAI_SANDBOX=0 node src/index.js");
            console.error("=".repeat(64) + "\n");

            isStarting = false;
            cleanupAndExit(1);
            return;
        }
    }

    const taskEnv = {
        ...process.env,
        MULTIAI_REPO_DIR: repoRoot,
        MULTIAI_WORKSPACE_DIR: process.cwd()
    };

    try {
        if (profile.mode === "direct" || !config.enabled) {
            if (engine === "go") {
                const daemonArgs = [];
                if (ipcType === "socket" && process.platform !== "win32") {
                    daemonArgs.push("--socket", socketPath);
                } else {
                    daemonArgs.push("--port", String(taskPort));
                }

                taskProcess = spawn(goBinaryPath, daemonArgs, {
                    cwd: process.cwd(),
                    env: taskEnv,
                    detached: process.platform !== "win32",
                    stdio: ["pipe", "pipe", "pipe"]
                });
            } else {
                const taskArgs = [taskScript];
                if (ipcType === "socket" && process.platform !== "win32") {
                    taskArgs.push("--socket", socketPath);
                } else {
                    taskArgs.push("--port", String(taskPort));
                }

                taskProcess = spawn(process.execPath, taskArgs, {
                    cwd: process.cwd(),
                    env: taskEnv,
                    detached: process.platform !== "win32",
                    stdio: ["pipe", "pipe", "pipe"]
                });
            }
        } else {
            const shieldMounts = getSandboxShieldArgs();
            let startupTemplate = profile.startup;
            if (engine === "go") {
                startupTemplate = startupTemplate
                    .replace(/node\s+\{TASK_SERVER_SCRIPT\}/g, goBinaryPath)
                    .replace(/node\s+\/workspace\/(daemon\/)?server\.js/g, `/workspace/daemon/bin/${goBinaryName}`)
                    .replace(/python3?\s+\{TASK_SERVER_SCRIPT\}/g, goBinaryPath)
                    .replace(/python3?\s+\/workspace\/(daemon\/)?task_server\.py/g, `/workspace/daemon/bin/${goBinaryName}`);
            } else {
                startupTemplate = startupTemplate
                    .replace(/python3?\s+\/workspace\/(daemon\/)?task_server\.py/g, `/workspace/daemon/node/server.js`)
                    .replace(/python3?\s+\{TASK_SERVER_SCRIPT\}/g, `node ${taskScript}`)
                    .replace(/\{TASK_SERVER_SCRIPT\}/g, taskScript);
            }

            const fullCmd = resolveCommandTemplate(startupTemplate, {
                PROJECT_PATH: process.cwd(),
                DATA_DIR: dataDir,
                TASK_PORT: taskPort,
                TASK_SOCKET: socketPath,
                IPC_TYPE: ipcType,
                TASK_SERVER_SCRIPT: engine === "go" ? goBinaryPath : taskScript,
                SHIELD_MOUNTS: shieldMounts
            });

            console.log(`[SANDBOX EXEC] ${fullCmd}`);

            taskProcess = spawn("/bin/sh", ["-c", fullCmd], {
                cwd: process.cwd(),
                env: taskEnv,
                detached: process.platform !== "win32",
                stdio: ["pipe", "pipe", "pipe"]
            });
        }
    } catch (err) {
        console.error(`[PROCESS ERROR] Failed to spawn task daemon: ${err.message}`);
        isStarting = false;
        return;
    }

    isStarting = false;
    console.log(`[PROCESS] ${daemonLabel} ready (PID ${taskProcess.pid}, profile ${resolvedId}, ipc ${ipcType})`);

    const logPrefix = engine === "go" ? "GO DAEMON" : "NODE DAEMON";
    // The daemon tags its own stdout lines; forward them instead of stacking prefixes
    taskProcess.stdout.on("data", (data) => {
        const text = data.toString().trim();
        if (text) console.log(text);
    });

    taskProcess.stderr.on("data", (data) => {
        const text = data.toString().trim();
        if (text) console.error(`[${logPrefix} STDERR] ${text}`);
    });

    taskProcess.on("close", (code) => {
        taskProcess = null;
        // On shutdown the daemon usually dies before this process handles its own SIGTERM,
        // so give the shutdown flag a moment before reporting a respawn that won't happen.
        setTimeout(() => {
            if (isShuttingDown) return;
            // code === null means a signal killed it (usually shutdown); stay quiet there
            if (code !== null) {
                console.log(`[PROCESS] ${daemonLabel} exited with code ${code}, respawning in 1s`);
            }
            if (respawnTimer) clearTimeout(respawnTimer);
            respawnTimer = setTimeout(() => {
                respawnTimer = null;
                startTaskServer();
            }, 1000);
        }, 250);
    });

    taskProcess.on("error", (err) => {
        console.error(`[PROCESS ERROR] Task daemon error: ${err.message}`);
    });
}

function cleanupAndExit(exitCode = 0) {
    isShuttingDown = true;
    if (respawnTimer) {
        clearTimeout(respawnTimer);
        respawnTimer = null;
    }
    if (taskProcess && !taskProcess.killed) {
        console.log(`[PROCESS] Terminating task daemon (PID: ${taskProcess.pid})...`);
        taskProcess.removeAllListeners("close");
        killProcessTree(taskProcess, "SIGTERM");
        taskProcess = null;
    }
    const taskPort = process.env.TASK_PORT || 5000;
    freePort(taskPort);
    try {
        const sock = getTaskServerSocketPath();
        if (fs.existsSync(sock)) fs.unlinkSync(sock);
    } catch (_) {}
    process.exit(exitCode);
}

function initSupervisor() {
    startTaskServer();

    process.on("SIGINT", () => {
        console.log("\n[PROCESS] Received SIGINT (Ctrl+C). Cleaning up...");
        cleanupAndExit(0);
    });

    process.on("SIGTERM", () => {
        console.log("\n[PROCESS] Received SIGTERM. Cleaning up...");
        cleanupAndExit(0);
    });

    process.on("uncaughtException", (err) => {
        if (err && (err.code === "ERR_STREAM_WRITE_AFTER_END" || err.code === "ECONNRESET" || err.code === "EPIPE")) {
            console.warn("[PROCESS] Handled client connection disconnect / stream error:", err.code);
            return;
        }
        console.error("[PROCESS] Uncaught exception:", err);
        cleanupAndExit(1);
    });
}

module.exports = {
    initSupervisor,
    startTaskServer,
    restartTaskServer,
    startPythonTaskServer: startTaskServer,
    restartPythonTaskServer: restartTaskServer,
    getTaskDaemonEngine,
    getActiveSandboxProfileId: () => activeSandboxProfileId,
    cleanupAndExit
};
