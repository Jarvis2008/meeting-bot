import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import WebSocket from "ws";
import { getFreeTcpPort, launchNativeChrome, waitForCdp } from "./chrome.js";
import { joinGoogleMeet, monitorGoogleMeet } from "./platforms/google-meet.js";
import { joinTeams, monitorTeams } from "./platforms/teams.js";
import { joinZoom, monitorZoom } from "./platforms/zoom.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

function env(name, fallback = undefined) {
  return process.env[name] ?? fallback;
}

function boolEnv(name, fallback = false) {
  const value = process.env[name];
  if (value === undefined) return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function numberEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) ? value : fallback;
}

function resolveWorkspacePath(value) {
  if (!value) return value;
  return path.isAbsolute(value) ? value : path.resolve(rootDir, value);
}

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

const platformOrigins = {
  google_meet: "https://meet.google.com",
  teams: "https://teams.microsoft.com",
  zoom: "https://zoom.us"
};

class CaptureSocket {
  constructor(url) {
    this.url = url;
    this.socket = null;
    this.queue = [];
    this.open = false;
  }

  connect() {
    return new Promise((resolve) => {
      const socket = new WebSocket(this.url);
      this.socket = socket;

      socket.on("open", () => {
        this.open = true;
        console.log(`[sink] connected to ${this.url}`);
        for (const item of this.queue.splice(0)) this.send(item);
        resolve();
      });

      socket.on("error", (error) => {
        console.warn(`[sink] ${error.message}; audio will be queued until receiver is available`);
        resolve();
      });

      socket.on("close", () => {
        this.open = false;
        console.warn("[sink] connection closed");
      });
    });
  }

  send(message) {
    if (!this.open || this.socket?.readyState !== WebSocket.OPEN) {
      if (message.type !== "audio_chunk") console.log(`[capture] ${message.type}`, message);
      if (this.queue.length < 100 && message.type !== "audio_chunk") this.queue.push(message);
      return;
    }
    this.socket.send(JSON.stringify(message));
  }

  close() {
    this.socket?.close();
  }
}

async function createBrowserSession(config) {
  if (config.browserMode === "playwright") {
    const launchOptions = {
      headless: config.headless,
      viewport: { width: 1440, height: 1000 },
      args: [
        "--autoplay-policy=no-user-gesture-required",
        "--use-fake-device-for-media-stream",
        "--use-fake-ui-for-media-stream",
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage"
      ]
    };

    if (config.chromeExecutablePath) {
      launchOptions.executablePath = config.chromeExecutablePath;
    } else {
      launchOptions.channel = config.browserChannel;
    }

    const context = await chromium.launchPersistentContext(config.userDataDir, launchOptions);
    return { context, close: async () => context.close() };
  }

  const cdpPort = config.cdpPort || await getFreeTcpPort();
  const { child, chromePath } = launchNativeChrome({
    chromeExecutablePath: config.chromeExecutablePath,
    userDataDir: config.userDataDir,
    remoteDebuggingPort: cdpPort,
    extraArgs: [
      "--autoplay-policy=no-user-gesture-required",
      "--window-size=1440,1000",
      ...(config.headless ? ["--headless=new"] : [])
    ]
  });
  console.log(`[bot] launched ${config.headless ? "headless " : ""}native Chrome: ${chromePath}`);
  console.log(`[bot] waiting for CDP on 127.0.0.1:${cdpPort}`);

  const cdpEndpoint = await waitForCdp(cdpPort, 20000);
  const browser = await chromium.connectOverCDP(cdpEndpoint);
  const context = browser.contexts()[0];
  if (!context) throw new Error("CDP connection did not expose a browser context.");

  return {
    context,
    close: async () => {
      await browser.close().catch(() => {});
      if (!child.killed) child.kill("SIGTERM");
    }
  };
}

async function main() {
  const meetingUrl = env("MEETING_URL");
  if (!meetingUrl) {
    throw new Error("MEETING_URL is required.");
  }

  const platform = detectPlatform(meetingUrl);
  if (!platform) {
    throw new Error(`Unsupported meeting URL: ${meetingUrl}\nSupported: Google Meet, Microsoft Teams, Zoom`);
  }

  const botId = env("BOT_ID", `bot-${Date.now()}`);
  const config = {
    botId,
    platform,
    meetingUrl,
    botName: env("BOT_NAME", "Meeting Capture Bot"),
    selfName: env("SELF_NAME", env("BOT_NAME", "Meeting Capture Bot")),
    captureWsUrl: env("CAPTURE_WS_URL", "ws://127.0.0.1:7071"),
    headless: boolEnv("HEADLESS", false),
    userDataDir: resolveWorkspacePath(env("USER_DATA_DIR", `.chrome-profile-${botId}`)),
    browserChannel: env("BROWSER_CHANNEL", "chrome"),
    browserMode: env("BROWSER_MODE", "cdp"),
    chromeExecutablePath: env("CHROME_EXECUTABLE_PATH"),
    cdpPort: env("CDP_PORT") ? numberEnv("CDP_PORT", 0) : 0,
    joinTimeoutMs: numberEnv("JOIN_TIMEOUT_MS", 180000),
    maxMeetingMs: numberEnv("MAX_MEETING_MS", 0),
    openPeoplePanel: boolEnv("OPEN_PEOPLE_PANEL", true),
    requireSignedIn: boolEnv("REQUIRE_SIGNED_IN", false),
    audioChunkMs: numberEnv("AUDIO_CHUNK_MS", 10000),
    targetSampleRate: numberEnv("TARGET_SAMPLE_RATE", 16000),
    streamPrefix: env("STREAM_PREFIX", botId)
  };

  console.log(`[bot] starting | platform: ${platform} | bot: ${botId}`);
  fs.mkdirSync(config.userDataDir, { recursive: true });

  const sink = new CaptureSocket(config.captureWsUrl);
  await sink.connect();

  const browserSession = await createBrowserSession(config);
  const { context } = browserSession;

  // Grant mic+camera globally (no origin = all origins).
  // This suppresses the browser-level permission popup for all platforms,
  // including Zoom iframes and any subdomains that call getUserMedia().
  await context.grantPermissions(["microphone", "camera"]);

  // Inject platform config and audio capture script
  await context.exposeFunction("__meetingBotEmit", (message) => sink.send(message));
  await context.addInitScript({
    content: `
      window.__MEETING_BOT_TARGET_SAMPLE_RATE = ${JSON.stringify(config.targetSampleRate)};
      window.__MEETING_BOT_AUDIO_CHUNK_MS = ${JSON.stringify(config.audioChunkMs)};
      window.__MEETING_BOT_SELF_NAME = ${JSON.stringify(config.selfName)};
      window.__MEETING_BOT_PLATFORM = ${JSON.stringify(platform)};
      window.__MEETING_BOT_STREAM_PREFIX = ${JSON.stringify(config.streamPrefix)};
      window.__MEETING_BOT_ALLOW_NON_MEET = true;
    `
  });
  await context.addInitScript({ path: path.join(__dirname, "browser-capture.js") });

  const page = await context.newPage();
  page.on("console", (message) => {
    const text = message.text();
    if (!/Failed to load resource|favicon/i.test(text)) {
      console.log(`[browser:${message.type()}] ${text}`);
    }
  });
  page.on("pageerror", (error) => console.warn(`[browser:error] ${error.message}`));

  let closing = false;
  const close = async (reason) => {
    if (closing) return;
    closing = true;
    console.log(`[bot] closing: ${reason}`);
    sink.send({ type: "bot_stopping", reason, platform, botId, capturedAt: new Date().toISOString() });
    await browserSession.close().catch(() => {});
    sink.close();
  };

  process.once("SIGINT", () => close("sigint").finally(() => process.exit(0)));
  process.once("SIGTERM", () => close("sigterm").finally(() => process.exit(0)));

  if (config.maxMeetingMs > 0) {
    setTimeout(() => {
      close(`max_meeting_ms_${config.maxMeetingMs}`).finally(() => process.exit(0));
    }, config.maxMeetingMs);
  }

  // Platform-specific join
  const joiners = { google_meet: joinGoogleMeet, teams: joinTeams, zoom: joinZoom };
  const monitors = { google_meet: monitorGoogleMeet, teams: monitorTeams, zoom: monitorZoom };

  await joiners[platform](page, config);
  sink.send({ type: "bot_joined", meetingUrl, platform, botId, capturedAt: new Date().toISOString() });

  await monitors[platform](page, config, close);
}

main().catch((error) => {
  console.error(`[bot] ${error.stack || error.message}`);
  process.exitCode = 1;
});
