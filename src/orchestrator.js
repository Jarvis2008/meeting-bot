/**
 * Orchestrator — HTTP API for managing up to MAX_BOTS concurrent meeting bots.
 *
 * POST   /bots          { meetingUrl }  → launch a bot, returns { botId }
 * GET    /bots                          → list all running bots
 * GET    /bots/:id                      → get single bot status
 * DELETE /bots/:id                      → stop a bot
 * GET    /health                        → health check
 *
 * Each bot gets:
 *   - An isolated Chrome profile at .chrome-profile-<botId>/
 *   - A unique STREAM_PREFIX so audio files don't collide in the shared receiver
 *   - Its own Node.js child process
 *
 * The receiver (src/receiver.js) runs separately and accepts all bot connections.
 */

import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { cpSync } from "node:fs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const MAX_BOTS = Number(process.env.MAX_BOTS || 5);
const PORT = Number(process.env.ORCHESTRATOR_PORT || 3000);
const CAPTURE_WS_URL = process.env.CAPTURE_WS_URL || "ws://127.0.0.1:7071";
const HEADLESS = process.env.HEADLESS || "true";
const BROWSER_MODE = process.env.BROWSER_MODE || "playwright";
// Base logged-in Chrome profile — seeded into each bot's isolated profile on spawn
const BASE_PROFILE_DIR = path.resolve(rootDir, process.env.BASE_PROFILE_DIR || ".chrome-profile");

// Map of botId → { child, meetingUrl, platform, startedAt, profileDir }
const bots = new Map();

function detectPlatform(url) {
  try {
    const { hostname } = new URL(url);
    if (hostname === "meet.google.com") return "google_meet";
    if (hostname.includes("teams.microsoft.com") || hostname.includes("teams.live.com")) return "teams";
    if (hostname.includes("zoom.us")) return "zoom";
    return null;
  } catch (_) {
    return null;
  }
}

function generateBotId() {
  return `bot-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function seedProfile(profileDir) {
  if (!fs.existsSync(BASE_PROFILE_DIR)) {
    console.warn(`[orchestrator] base profile not found at ${BASE_PROFILE_DIR} — bot will run unauthenticated. Run: npm run login`);
    fs.mkdirSync(profileDir, { recursive: true });
    return;
  }
  try {
    cpSync(BASE_PROFILE_DIR, profileDir, { recursive: true });
    console.log(`[orchestrator] seeded profile for bot from ${BASE_PROFILE_DIR}`);
  } catch (error) {
    console.warn(`[orchestrator] profile copy failed: ${error.message} — bot will run unauthenticated`);
    fs.mkdirSync(profileDir, { recursive: true });
  }
}

function spawnBot(botId, meetingUrl) {
  const profileDir = path.join(rootDir, `.chrome-profile-${botId}`);
  seedProfile(profileDir);

  const childEnv = {
    ...process.env,
    MEETING_URL: meetingUrl,
    BOT_ID: botId,
    USER_DATA_DIR: profileDir,
    STREAM_PREFIX: botId,
    CAPTURE_WS_URL,
    HEADLESS,
    BROWSER_MODE
  };

  const child = spawn(process.execPath, [path.join(rootDir, "src/index.js")], {
    cwd: rootDir,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"]
  });

  child.stdout.on("data", (data) => process.stdout.write(`[${botId}] ${data}`));
  child.stderr.on("data", (data) => process.stderr.write(`[${botId}] ${data}`));

  child.on("exit", (code, signal) => {
    console.log(`[orchestrator] bot exited | id: ${botId} | code: ${code} | signal: ${signal}`);
    bots.delete(botId);
    // Clean up isolated Chrome profile
    fs.rm(profileDir, { recursive: true, force: true }, () => {});
  });

  child.on("error", (error) => {
    console.error(`[orchestrator] failed to spawn bot ${botId}: ${error.message}`);
    bots.delete(botId);
  });

  return { child, profileDir };
}

function respond(res, statusCode, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body)
  });
  res.end(body);
}

function botSummary(botId, bot) {
  return {
    botId,
    platform: bot.platform,
    meetingUrl: bot.meetingUrl,
    startedAt: bot.startedAt,
    uptimeMs: Date.now() - new Date(bot.startedAt).getTime()
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      try { resolve(JSON.parse(body || "{}")); }
      catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost`);
  const pathname = url.pathname.replace(/\/$/, "") || "/";

  try {
    // GET /health
    if (req.method === "GET" && pathname === "/health") {
      return respond(res, 200, { status: "ok", bots: bots.size, maxBots: MAX_BOTS });
    }

    // GET /bots
    if (req.method === "GET" && pathname === "/bots") {
      const list = [...bots.entries()].map(([id, bot]) => botSummary(id, bot));
      return respond(res, 200, { bots: list, count: list.length, maxBots: MAX_BOTS });
    }

    // POST /bots
    if (req.method === "POST" && pathname === "/bots") {
      let data;
      try {
        data = await readBody(req);
      } catch (_) {
        return respond(res, 400, { error: "Invalid JSON body" });
      }

      const { meetingUrl } = data;
      if (!meetingUrl || typeof meetingUrl !== "string") {
        return respond(res, 400, { error: "meetingUrl is required" });
      }

      const platform = detectPlatform(meetingUrl);
      if (!platform) {
        return respond(res, 400, {
          error: "Unsupported meeting URL. Use Google Meet, Microsoft Teams, or Zoom URLs."
        });
      }

      if (bots.size >= MAX_BOTS) {
        return respond(res, 429, {
          error: `Max concurrent bots reached (${MAX_BOTS}). Stop an existing bot first.`,
          running: bots.size
        });
      }

      const botId = generateBotId();
      const { child, profileDir } = spawnBot(botId, meetingUrl);
      const startedAt = new Date().toISOString();

      bots.set(botId, { child, meetingUrl, platform, startedAt, profileDir });
      console.log(`[orchestrator] launched | id: ${botId} | platform: ${platform} | url: ${meetingUrl}`);

      return respond(res, 201, botSummary(botId, bots.get(botId)));
    }

    // GET /bots/:id
    const getMatch = pathname.match(/^\/bots\/([^/]+)$/);
    if (req.method === "GET" && getMatch) {
      const botId = getMatch[1];
      const bot = bots.get(botId);
      if (!bot) return respond(res, 404, { error: "Bot not found" });
      return respond(res, 200, botSummary(botId, bot));
    }

    // DELETE /bots/:id
    const deleteMatch = pathname.match(/^\/bots\/([^/]+)$/);
    if (req.method === "DELETE" && deleteMatch) {
      const botId = deleteMatch[1];
      const bot = bots.get(botId);
      if (!bot) return respond(res, 404, { error: "Bot not found" });
      bot.child.kill("SIGTERM");
      console.log(`[orchestrator] stopping bot ${botId}`);
      return respond(res, 200, { botId, stopped: true });
    }

    respond(res, 404, { error: "Not found" });
  } catch (error) {
    console.error(`[orchestrator] request error: ${error.message}`);
    respond(res, 500, { error: "Internal server error" });
  }
});

// Graceful shutdown — stop all bots
function shutdown() {
  console.log("[orchestrator] shutting down — stopping all bots...");
  for (const [botId, bot] of bots.entries()) {
    console.log(`[orchestrator] stopping bot ${botId}`);
    bot.child.kill("SIGTERM");
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10000);
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

server.listen(PORT, () => {
  console.log(`[orchestrator] listening on http://localhost:${PORT}`);
  console.log(`[orchestrator] max bots: ${MAX_BOTS} | receiver: ${CAPTURE_WS_URL}`);
  console.log(`[orchestrator] supported platforms: Google Meet, Microsoft Teams, Zoom`);
});
