// Zoom platform handler — join flow and meeting monitor
// Uses Zoom web client (zoom.us/wc/join/...) to avoid native app launch prompts

function toZoomWebClientUrl(meetingUrl) {
  try {
    const url = new URL(meetingUrl);
    // Already a web client URL
    if (url.pathname.startsWith("/wc/")) return meetingUrl;

    // Convert *.zoom.us/j/MEETING_ID[?pwd=...] → same host /wc/join/MEETING_ID[?pwd=...]
    const match = url.pathname.match(/\/j\/(\d+)/);
    if (match) {
      const meetingId = match[1];
      const pwd = url.searchParams.get("pwd");
      const webUrl = new URL(`${url.protocol}//${url.hostname}/wc/join/${meetingId}`);
      if (pwd) webUrl.searchParams.set("pwd", pwd);
      return webUrl.toString();
    }
  } catch (_) {}
  return meetingUrl;
}

async function clickIfVisible(locator, timeout = 2000) {
  try {
    await locator.waitFor({ state: "visible", timeout });
    await locator.click({ timeout });
    return true;
  } catch (_) {
    return false;
  }
}

// Click any in-page button whose text matches a pattern
async function clickButtonByText(page, pattern, timeout = 3000) {
  try {
    const locator = page.locator("button, [role='button']").filter({ hasText: pattern }).first();
    await locator.waitFor({ state: "visible", timeout });
    await locator.click();
    return true;
  } catch (_) {
    return false;
  }
}

async function dismissZoomPrompts(page) {
  // "Join from Your Browser" link shown on the native-app-launch interstitial
  const browserJoinSelectors = [
    page.locator("a").filter({ hasText: /join from your browser/i }).first(),
    page.locator("[class*='joinLink']").first(),
    page.locator("a[href*='wc']").first()
  ];

  for (const locator of browserJoinSelectors) {
    if (await clickIfVisible(locator, 4000)) {
      console.log("[zoom] clicked 'Join from Your Browser'");
      await page.waitForTimeout(3000);
      return;
    }
  }
}

// Zoom web client shows an in-page "Allow" / "Join Audio" modal before and after joining.
// We poll for it so it gets dismissed as soon as it appears.
function startZoomPromptPoller(page) {
  let stopped = false;

  const poll = async () => {
    while (!stopped) {
      try {
        // DOM-level click on anything matching allow/join audio patterns
        const clicked = await page.evaluate(() => {
          const patterns = [
            /^allow$/i,
            /join audio by computer/i,
            /join with computer audio/i,
            /join audio/i,
            /start without audio/i,
          ];
          const els = [...document.querySelectorAll("button, [role='button'], a")];
          for (const el of els) {
            const text = (el.textContent || el.getAttribute("aria-label") || "").trim();
            if (patterns.some((p) => p.test(text))) {
              const rect = el.getBoundingClientRect();
              if (rect.width > 0 && rect.height > 0) {
                el.click();
                return text;
              }
            }
          }
          return null;
        });
        if (clicked) console.log(`[zoom] dismissed prompt: "${clicked}"`);
      } catch (_) {}
      await new Promise((r) => setTimeout(r, 800));
    }
  };

  // Auto-accept any browser-level dialogs
  page.on("dialog", async (dialog) => {
    console.log(`[zoom] browser dialog auto-accepted: ${dialog.message()}`);
    await dialog.accept().catch(() => {});
  });

  poll();
  return () => { stopped = true; };
}

async function fillZoomGuestName(page, botName) {
  const nameSelectors = [
    page.locator("#inputname"),
    page.locator('input[placeholder*="your name" i]'),
    page.locator('input[placeholder*="name" i]').first(),
    page.locator('input[type="text"]').first()
  ];

  for (const locator of nameSelectors) {
    try {
      await locator.waitFor({ state: "visible", timeout: 8000 });
      await locator.clear();
      await locator.fill(botName);
      console.log(`[zoom] filled guest name: ${botName}`);
      return true;
    } catch (_) {}
  }

  console.log("[zoom] no name field found");
  return false;
}

async function clickZoomJoin(page) {
  const joinSelectors = [
    page.locator("#joinBtn"),
    page.locator("button.join-btn"),
    page.getByRole("button", { name: /^join$/i }).first(),
    page.locator("button").filter({ hasText: /^join$/i }).first()
  ];

  for (const locator of joinSelectors) {
    if (await clickIfVisible(locator, 5000)) {
      console.log("[zoom] clicked join");
      return;
    }
  }

  throw new Error("Could not find Zoom join button.");
}

async function isZoomInMeeting(page) {
  return page.evaluate(() => {
    const text = document.body?.innerText || "";
    const hasLeave = [...document.querySelectorAll("button,[role='button']")].some((node) => {
      const label = node.getAttribute("aria-label") || node.textContent || "";
      return /leave|end meeting/i.test(label);
    });
    const hasMedia = [...document.querySelectorAll("audio, video")].some((el) => {
      return el.srcObject instanceof MediaStream && el.srcObject.getAudioTracks().length > 0;
    });
    const denied = /meeting is over|ended by host|invalid meeting/i.test(text);
    const waiting = /waiting for the host|please wait|host will admit/i.test(text);
    return { hasLeave, hasMedia, denied, waiting };
  }).catch(() => ({ hasLeave: false, hasMedia: false, denied: false, waiting: false }));
}

export async function joinZoom(page, config) {
  // Convert to web client URL (preserves the original subdomain, e.g. us05web.zoom.us)
  const webClientUrl = toZoomWebClientUrl(config.meetingUrl);
  console.log(`[zoom] navigating to ${webClientUrl}`);

  // Start polling for Allow/Join Audio prompts immediately — they can appear at any time
  const stopPoller = startZoomPromptPoller(page);
  config._stopZoomPoller = stopPoller;

  await page.goto(webClientUrl, { waitUntil: "domcontentloaded", timeout: 90000 });
  await page.waitForTimeout(3000);

  // Handle "Launch Meeting" interstitial if redirected away from /wc/
  await dismissZoomPrompts(page);

  // Log visible elements to help debug
  const visibleButtons = await page.evaluate(() =>
    [...document.querySelectorAll("button, [role='button'], input[type='submit'], a")]
      .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
      .map((el) => (el.textContent || el.getAttribute("aria-label") || "").trim())
      .filter(Boolean)
      .slice(0, 20)
  );
  console.log("[zoom] visible elements on pre-join:", visibleButtons);

  await fillZoomGuestName(page, config.botName);
  await clickZoomJoin(page);
  await page.evaluate(() => window.__meetingBotAudioCapture?.start?.()).catch(() => {});

  // Wait for meeting to be active (poller handles Allow prompts in background)
  const start = Date.now();
  while (Date.now() - start < config.joinTimeoutMs) {
    const state = await isZoomInMeeting(page);
    if (state.denied) throw new Error("Zoom meeting ended or bot was denied.");
    if (state.hasLeave || state.hasMedia) {
      console.log("[zoom] in meeting");
      break;
    }
    if (state.waiting) console.log("[zoom] waiting for host to admit...");
    await page.waitForTimeout(3000);
  }

  await page.evaluate(() => window.__meetingBotAudioCapture?.start?.()).catch(() => {});
}

export async function monitorZoom(page, config, close) {
  while (true) {
    const left = await page.evaluate(() => {
      const text = document.body?.innerText || "";
      return /meeting is over|meeting ended|this meeting has been ended|you have left/i.test(text);
    }).catch(() => false);

    if (left) {
      if (config._stopZoomPoller) config._stopZoomPoller();
      await close("meeting_left");
      return;
    }

    await page.evaluate(() => window.__meetingBotAudioCapture?.scan?.()).catch(() => {});
    await page.waitForTimeout(5000).catch(() => {});
  }
}
