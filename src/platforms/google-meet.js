// Google Meet platform handler — join flow and meeting monitor

async function clickIfVisible(locator, timeout = 1000) {
  try {
    await locator.waitFor({ state: "visible", timeout });
    await locator.click({ timeout });
    return true;
  } catch (_) {
    return false;
  }
}

async function dismissPrompts(page) {
  const labels = [/got it/i, /dismiss/i, /continue/i, /not now/i];
  for (const label of labels) {
    await clickIfVisible(page.getByRole("button", { name: label }).first(), 600);
  }
}

async function fillGuestName(page, botName, requireSignedIn) {
  const locators = [
    page.getByLabel(/your name/i).first(),
    page.locator('input[placeholder*="name" i]').first(),
    page.locator('input[type="text"]').first()
  ];

  for (const locator of locators) {
    try {
      await locator.waitFor({ state: "visible", timeout: 5000 });
      if (requireSignedIn) {
        throw new Error(
          "Meet is showing the guest name field — the bot profile is not signed in. Run npm run login first."
        );
      }
      await locator.fill(botName);
      console.log(`[google-meet] filled guest name: ${botName}`);
      return true;
    } catch (_) {}
  }

  console.log("[google-meet] no guest name field found; assuming signed-in profile");
  return false;
}

async function turnOffPrejoinMedia(page) {
  const controls = [
    { name: "microphone", on: /turn off microphone|mute microphone/i },
    { name: "camera", on: /turn off camera/i }
  ];

  for (const control of controls) {
    const buttons = await page.locator("button").evaluateAll((nodes) =>
      nodes.map((node, index) => ({
        index,
        label: node.getAttribute("aria-label") || node.textContent || ""
      }))
    );

    const match = buttons.find((button) => control.on.test(button.label));
    if (!match) {
      console.log(`[google-meet] ${control.name} already off or unavailable`);
      continue;
    }

    try {
      await page.locator("button").nth(match.index).click({ timeout: 1000 });
      console.log(`[google-meet] turned off ${control.name}`);
      await page.waitForTimeout(300);
    } catch (_) {
      console.log(`[google-meet] could not toggle ${control.name}`);
    }
  }
}

async function clickJoin(page) {
  const joinButtons = [
    /ask to join/i,
    /join now/i,
    /join/i,
    /continue without microphone and camera/i
  ];

  for (const label of joinButtons) {
    const locator = page.getByRole("button", { name: label }).first();
    if (await clickIfVisible(locator, 5000)) {
      console.log(`[google-meet] clicked join: ${label}`);
      return;
    }
  }

  throw new Error("Could not find a Google Meet join button.");
}

async function hasPeoplePanel(page) {
  return page.evaluate(() => {
    const text = document.body?.innerText || "";
    return /in this meeting|people in this call|contributors|add others|search for people/i.test(text);
  }).catch(() => false);
}

async function clickVisibleButtonByPattern(page, patterns) {
  return page.evaluate((patternSources) => {
    const patterns = patternSources.map((source) => new RegExp(source, "i"));
    const buttons = [...document.querySelectorAll("button,[role='button'],[role='tab']")];

    function isVisible(node) {
      const rect = node.getBoundingClientRect?.();
      const style = window.getComputedStyle(node);
      return Boolean(
        rect && rect.width > 0 && rect.height > 0 &&
        style.visibility !== "hidden" && style.display !== "none" &&
        Number(style.opacity || "1") > 0
      );
    }

    function labelFor(node) {
      return [
        node.getAttribute("aria-label"),
        node.getAttribute("data-tooltip"),
        node.getAttribute("title"),
        node.innerText,
        node.textContent
      ].filter(Boolean).join(" ");
    }

    const candidates = buttons
      .filter(isVisible)
      .map((node) => ({ node, label: labelFor(node).replace(/\s+/g, " ").trim() }))
      .filter((c) => patterns.some((p) => p.test(c.label)));

    const candidate = candidates[0];
    if (!candidate) {
      return {
        clicked: false,
        visibleButtons: buttons.filter(isVisible)
          .map((node) => labelFor(node).replace(/\s+/g, " ").trim())
          .filter(Boolean)
          .slice(0, 60)
      };
    }

    candidate.node.click();
    return { clicked: true, label: candidate.label };
  }, patterns.map((p) => p.source));
}

async function openPeoplePanel(page) {
  if (await hasPeoplePanel(page)) return true;

  await page.bringToFront().catch(() => {});
  const viewport = page.viewportSize() || { width: 1440, height: 1000 };
  await page.mouse.move(Math.floor(viewport.width / 2), Math.max(1, viewport.height - 24)).catch(() => {});
  await page.waitForTimeout(300);

  const directPatterns = [/show everyone/, /people/, /participants/, /open people/, /participant list/, /people_alt/, /group/, /person/];
  const directResult = await clickVisibleButtonByPattern(page, directPatterns);
  if (directResult.clicked) {
    console.log(`[google-meet] clicked people control: ${directResult.label}`);
    await page.waitForTimeout(1200);
    if (await hasPeoplePanel(page)) return true;
  }

  const sideResult = await clickVisibleButtonByPattern(page, [/side panel/, /open side panel/]);
  if (sideResult.clicked) {
    await page.waitForTimeout(1000);
    const nestedResult = await clickVisibleButtonByPattern(page, directPatterns);
    if (nestedResult.clicked) {
      await page.waitForTimeout(1000);
      if (await hasPeoplePanel(page)) return true;
    }
  }

  return false;
}

export async function joinGoogleMeet(page, config) {
  console.log(`[google-meet] navigating to ${config.meetingUrl}`);
  await page.goto(config.meetingUrl, { waitUntil: "domcontentloaded", timeout: 90000 });
  await page.bringToFront();
  await page.waitForTimeout(5000);
  await dismissPrompts(page);
  await fillGuestName(page, config.botName, config.requireSignedIn);
  await turnOffPrejoinMedia(page);
  await dismissPrompts(page);
  await clickJoin(page);
  await page.evaluate(() => window.__meetingBotAudioCapture?.start?.()).catch(() => {});

  // Wait for meeting to be active
  const start = Date.now();
  while (Date.now() - start < config.joinTimeoutMs) {
    const state = await page.evaluate(() => {
      const text = document.body.innerText || "";
      const hasLeaveButton = [...document.querySelectorAll("button,[role='button']")].some((node) =>
        /leave call/i.test(node.getAttribute("aria-label") || node.textContent || "")
      );
      const mediaCount = [...document.querySelectorAll("audio, video")].filter((el) => {
        const stream = el.srcObject;
        return stream instanceof MediaStream && stream.getAudioTracks().length > 0;
      }).length;

      return {
        awaitingAdmission: /ask(ed)? to join|someone in the call will let you in|waiting to be let in/i.test(text),
        denied: /you can't join|not allowed|denied|removed from the call/i.test(text),
        hasLeaveButton,
        mediaCount
      };
    });

    if (state.denied) throw new Error("Google Meet denied or removed the bot.");
    if (state.hasLeaveButton || state.mediaCount > 0) {
      console.log(`[google-meet] in meeting; media elements: ${state.mediaCount}`);
      break;
    }
    if (state.awaitingAdmission) console.log("[google-meet] waiting for host admission...");
    await page.waitForTimeout(3000);
  }

  if (config.openPeoplePanel) await openPeoplePanel(page);
  await page.evaluate(() => window.__meetingBotAudioCapture?.start?.()).catch(() => {});
}

export async function monitorGoogleMeet(page, config, close) {
  while (true) {
    const left = await page.evaluate(() => {
      const text = document.body.innerText || "";
      return /you left the meeting|return to home screen|rejoin/i.test(text);
    }).catch(() => false);

    if (left) { await close("meeting_left"); return; }

    if (config.openPeoplePanel && !(await hasPeoplePanel(page))) {
      await openPeoplePanel(page);
    }
    await page.waitForTimeout(5000).catch(() => {});
  }
}
