// Microsoft Teams platform handler — join flow and meeting monitor

async function clickIfVisible(locator, timeout = 2000) {
  try {
    await locator.waitFor({ state: "visible", timeout });
    await locator.click({ timeout });
    return true;
  } catch (_) {
    return false;
  }
}

// Teams sometimes loads inside an iframe — resolve the correct frame
async function getTeamsFrame(page) {
  try {
    // Check if Teams loaded the meeting directly in the main frame
    await page.waitForSelector("[data-tid='prejoin-display-name-input'], #prejoin-display-name", {
      timeout: 5000
    });
    return page;
  } catch (_) {}

  // Try to find a child frame that hosts the meeting UI
  for (const frame of page.frames()) {
    try {
      await frame.waitForSelector("[data-tid='prejoin-display-name-input']", { timeout: 2000 });
      return frame;
    } catch (_) {}
  }

  return page;
}

async function dismissTeamsPrompts(page) {
  // "Continue on this browser" button appears when navigating to a Teams URL
  const continueSelectors = [
    page.getByText(/continue on this browser/i).first(),
    page.getByRole("button", { name: /continue on this browser/i }).first(),
    page.locator("[data-tid='joinOnWeb']").first(),
    page.locator("button").filter({ hasText: /continue on this browser/i }).first()
  ];

  for (const locator of continueSelectors) {
    if (await clickIfVisible(locator, 3000)) {
      console.log("[teams] clicked 'Continue on this browser'");
      await page.waitForTimeout(3000);
      break;
    }
  }

  // Dismiss cookie/privacy banners
  const dismissSelectors = [
    page.getByRole("button", { name: /accept|dismiss|got it|close/i }).first(),
    page.locator("[data-tid='cookie-banner-accept']").first()
  ];

  for (const locator of dismissSelectors) {
    await clickIfVisible(locator, 1000);
  }
}

async function fillTeamsGuestName(page, botName) {
  const nameSelectors = [
    // Enterprise Teams
    page.locator("[data-tid='prejoin-display-name-input']"),
    page.locator("#prejoin-display-name"),
    // Teams Live (teams.live.com) — simpler pre-join page
    page.locator('input[placeholder*="your name" i]').first(),
    page.locator('input[placeholder*="name" i]').first(),
    page.locator('input[type="text"]').first()
  ];

  for (const locator of nameSelectors) {
    try {
      await locator.waitFor({ state: "visible", timeout: 10000 });
      await locator.clear();
      await locator.fill(botName);
      console.log(`[teams] filled guest name: ${botName}`);
      return true;
    } catch (_) {}
  }

  console.log("[teams] no name field found; may already be signed in");
  return false;
}

async function turnOffTeamsMedia(page) {
  // Mute mic before joining
  const micSelectors = [
    page.locator("[data-tid='toggle-mute']"),
    page.locator("[data-tid='microphone-button']"),
    page.locator("button[aria-label*='mute' i]"),
    page.locator("button[aria-label*='microphone' i]")
  ];

  for (const locator of micSelectors) {
    try {
      const el = await locator.first().elementHandle({ timeout: 2000 });
      if (!el) continue;
      const ariaLabel = await el.getAttribute("aria-label") || "";
      const ariaPressed = await el.getAttribute("aria-pressed") || "";
      // Only click if mic is currently ON (not already muted)
      if (!/muted|off/i.test(ariaLabel) && ariaPressed !== "true") {
        await el.click();
        console.log("[teams] muted microphone");
      }
      break;
    } catch (_) {}
  }

  // Turn off camera
  const camSelectors = [
    page.locator("[data-tid='toggle-video']"),
    page.locator("[data-tid='camera-button']"),
    page.locator("button[aria-label*='camera' i]"),
    page.locator("button[aria-label*='video' i]")
  ];

  for (const locator of camSelectors) {
    try {
      const el = await locator.first().elementHandle({ timeout: 2000 });
      if (!el) continue;
      const ariaLabel = await el.getAttribute("aria-label") || "";
      const ariaPressed = await el.getAttribute("aria-pressed") || "";
      if (!/off|disabled/i.test(ariaLabel) && ariaPressed !== "true") {
        await el.click();
        console.log("[teams] turned off camera");
      }
      break;
    } catch (_) {}
  }
}

async function clickTeamsJoin(page) {
  // Try all known selectors across enterprise Teams and Teams Live (teams.live.com)
  const joinSelectors = [
    // Enterprise Teams data-tid attributes
    page.locator("[data-tid='prejoin-join-button']"),
    // Teams Live uses role-based buttons without data-tid
    page.getByRole("button", { name: /join now/i }).first(),
    page.getByRole("button", { name: /^join$/i }).first(),
    // Broader text matches as fallback
    page.locator("button").filter({ hasText: /join now/i }).first(),
    page.locator("button").filter({ hasText: /^join$/i }).first(),
    // Teams Live may render a link styled as a button
    page.locator("a").filter({ hasText: /join now/i }).first()
  ];

  for (const locator of joinSelectors) {
    if (await clickIfVisible(locator, 5000)) {
      console.log("[teams] clicked join");
      return;
    }
  }

  // Last resort: find any visible button whose text loosely matches "join"
  const clicked = await page.evaluate(() => {
    const candidates = [...document.querySelectorAll("button, [role='button'], a[role='button']")];
    for (const el of candidates) {
      const text = (el.textContent || el.getAttribute("aria-label") || "").trim().toLowerCase();
      if (/^join/.test(text)) {
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          el.click();
          return text;
        }
      }
    }
    return null;
  });

  if (clicked) {
    console.log(`[teams] clicked join via fallback: "${clicked}"`);
    return;
  }

  throw new Error("Could not find Teams join button.");
}

async function isTeamsInMeeting(page) {
  return page.evaluate(() => {
    const text = document.body?.innerText || "";
    const hasLeave = [...document.querySelectorAll("button,[role='button']")].some((node) => {
      const label = node.getAttribute("aria-label") || node.getAttribute("data-tid") || node.textContent || "";
      return /leave|hang.?up|end call/i.test(label) || label.includes("hangup");
    });
    const hasMedia = [...document.querySelectorAll("audio, video")].some((el) => {
      return el.srcObject instanceof MediaStream && el.srcObject.getAudioTracks().length > 0;
    });
    const denied = /meeting has ended|you were removed|can't join/i.test(text);
    const waiting = /waiting in the lobby|someone will let you in|waiting to join/i.test(text);
    return { hasLeave, hasMedia, denied, waiting };
  }).catch(() => ({ hasLeave: false, hasMedia: false, denied: false, waiting: false }));
}

export async function joinTeams(page, config) {
  console.log(`[teams] navigating to ${config.meetingUrl}`);
  await page.goto(config.meetingUrl, { waitUntil: "domcontentloaded", timeout: 90000 });

  // Teams SPA needs extra time to bootstrap JS and render the pre-join screen
  await page.waitForTimeout(6000);
  await dismissTeamsPrompts(page);
  await page.waitForTimeout(3000);

  // Log visible buttons to help debug if join fails
  const visibleButtons = await page.evaluate(() =>
    [...document.querySelectorAll("button, [role='button'], input[type='submit']")]
      .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
      .map((el) => (el.textContent || el.getAttribute("aria-label") || "").trim())
      .filter(Boolean)
      .slice(0, 20)
  );
  console.log("[teams] visible buttons on pre-join:", visibleButtons);

  await fillTeamsGuestName(page, config.botName);
  await turnOffTeamsMedia(page);
  await clickTeamsJoin(page);
  await page.evaluate(() => window.__meetingBotAudioCapture?.start?.()).catch(() => {});

  // Wait for meeting to be active
  const start = Date.now();
  while (Date.now() - start < config.joinTimeoutMs) {
    const state = await isTeamsInMeeting(page);
    if (state.denied) throw new Error("Teams denied entry or meeting has ended.");
    if (state.hasLeave || state.hasMedia) {
      console.log("[teams] in meeting");
      break;
    }
    if (state.waiting) console.log("[teams] waiting in lobby...");
    await page.waitForTimeout(3000);
  }

  await page.evaluate(() => window.__meetingBotAudioCapture?.start?.()).catch(() => {});
}

export async function monitorTeams(page, config, close) {
  while (true) {
    const left = await page.evaluate(() => {
      const text = document.body?.innerText || "";
      return /meeting has ended|you left the meeting|call ended|you were removed/i.test(text);
    }).catch(() => false);

    if (left) { await close("meeting_left"); return; }

    // Re-trigger audio capture in case DOM changed
    await page.evaluate(() => window.__meetingBotAudioCapture?.scan?.()).catch(() => {});
    await page.waitForTimeout(5000).catch(() => {});
  }
}
