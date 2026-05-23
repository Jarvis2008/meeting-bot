(() => {
  if (window.__meetingBotAudioCapture) return;

  const allowNonMeetPages = Boolean(window.__MEETING_BOT_ALLOW_NON_MEET);
  const targetSampleRate = Number(window.__MEETING_BOT_TARGET_SAMPLE_RATE || 16000);
  const audioChunkMs = Math.max(250, Number(window.__MEETING_BOT_AUDIO_CHUNK_MS || 10000));
  const targetChunkSamples = Math.max(1, Math.round((targetSampleRate * audioChunkMs) / 1000));
  const selfName = cleanText(window.__MEETING_BOT_SELF_NAME || "");
  const platform = window.__MEETING_BOT_PLATFORM || "google_meet";
  const streamPrefix = window.__MEETING_BOT_STREAM_PREFIX || "";
  const mixedStreamId = streamPrefix ? `${streamPrefix}_mixed` : "mixed";
  const activeRmsThreshold = 0.006;
  const fallbackSilenceMs = 1200;

  function isTopLevelWindow() {
    try {
      return window.top === window;
    } catch (_) {
      return false;
    }
  }

  if (!allowNonMeetPages && !isTopLevelWindow()) return;

  // Platform-specific DOM selectors for speaker detection
  const platformSelectors = {
    google_meet: {
      participantSelectors: [
        "div[data-participant-id]",
        "[data-participant-id]",
        "[aria-label*='participant']",
        "[data-self-name]",
        ".participant-tile",
        ".video-tile"
      ],
      speakingClasses: [
        "Oaajhc", "HX2H7", "wEsLMd", "OgVli",
        "speaking", "active-speaker", "speaker-active",
        "speaking-indicator", "audio-active", "mic-active",
        "microphone-active", "voice-active", "speaking-border",
        "speaking-glow", "speaking-highlight"
      ],
      silenceClasses: [
        "gjg47c", "silent", "muted", "mic-off",
        "microphone-off", "audio-inactive", "participant-silent",
        "user-silent", "no-audio"
      ],
      nameSelectors: [
        "span.notranslate", "[data-self-name]", ".zWGUib",
        ".cS7aqe.N2K3jd", ".XWGOtd", "[data-tooltip*='name']",
        "[aria-label*='name']", ".participant-name", ".display-name", ".user-name"
      ],
      speakingIndicators: [
        "[data-audio-level]:not([data-audio-level='0'])",
        ".Oaajhc", ".HX2H7", ".wEsLMd", ".OgVli"
      ]
    },
    teams: {
      participantSelectors: [
        "[data-tid*='participant']",
        "[data-cid='calling-participant-stream']",
        "[class*='participantItem']",
        "[class*='participant-item']",
        "[class*='roster-list-item']",
        ".participant-list-item"
      ],
      speakingClasses: [
        "activeSpeaker", "active-speaker", "speaking",
        "isSpeaking", "audioActive", "is-speaking",
        "participant-speaking"
      ],
      silenceClasses: [
        "muted", "audioMuted", "is-muted", "participant-muted"
      ],
      nameSelectors: [
        "[data-tid='participant-display-name']",
        "[class*='displayName']",
        "[class*='participantName']",
        "[class*='roster-participant-name']",
        ".participant-name",
        ".display-name"
      ],
      speakingIndicators: [
        "[data-tid*='speaking']",
        "[class*='activeSpeaker']",
        "[class*='isSpeaking']",
        "[class*='speaking']"
      ]
    },
    zoom: {
      participantSelectors: [
        "[class*='participant-item']",
        ".participant-list__item",
        "[class*='video-avatar']",
        "[class*='speaker-active-container']",
        "[class*='video-box']",
        ".video-avatar__avatar"
      ],
      speakingClasses: [
        "speaker-active", "active-speaker", "speaking",
        "video-avatar--speaking", "is-speaking",
        "active-video", "speaking-border"
      ],
      silenceClasses: [
        "muted", "silent", "audio-muted"
      ],
      nameSelectors: [
        "[class*='displayName']",
        "[class*='participant-name']",
        ".video-avatar__avatar-title",
        "[class*='participantName']",
        ".participant-item__display-name"
      ],
      speakingIndicators: [
        "[class*='speaking']",
        "[class*='active-speaker']",
        "[class*='speaker-active']"
      ]
    }
  };

  const selectors = platformSelectors[platform] || platformSelectors.google_meet;

  const ignoredNames = new Set([
    "microphone",
    "camera",
    "captions",
    "more options",
    "leave call",
    "present now",
    "raise hand",
    "people",
    "chat",
    "activities",
    "meeting details",
    "you",
    "meet",
    "google meet",
    "host",
    "close",
    "details",
    "info",
    "tools",
    "apps",
    "alarm",
    "mic",
    "mood",
    "reframe",
    "backgrounds and effects",
    "your call is ending soon",
    "side panel",
    "left side panel",
    "call controls",
    "share screen",
    "send a reaction",
    "show more info"
  ]);

  let audioContext = null;
  let mixDestination = null;
  let mixSource = null;
  let processor = null;
  let silentGain = null;
  let sequence = 0;
  let sessionStartAt = null;
  let lastRms = 0;
  let pendingSampleCount = 0;
  let pendingSamples = [];
  let pendingChunkRelativeStartMs = null;
  const connectedStreams = new Set();
  const connectedSources = [];
  const activeSpeakers = new Map();
  const observedParticipants = new WeakSet();
  const participantStates = new Map();
  let fallbackSpeaker = null;
  let fallbackLastActiveAt = 0;

  function cleanText(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function emit(payload) {
    const message = {
      platform,
      pageUrl: location.href,
      emittedAt: new Date().toISOString(),
      ...payload
    };
    if (typeof window.__meetingBotEmit === "function") {
      Promise.resolve(window.__meetingBotEmit(message)).catch(() => {});
    }
  }

  function cleanSpeakerName(value) {
    if (!value) return null;
    const cleaned = cleanText(value)
      .replace(/\b(?:pin|unpin|remove|admit|deny|more actions|full screen|spotlight|tile)\b/gi, "")
      .replace(/\b(?:is speaking|speaking|presenting|is presenting|muted|unmuted|video|audio)\b/gi, "")
      .replace(/\b(?:microphone|camera|captions|hand raised|host controls|meeting)\b/gi, "")
      .replace(/[()]/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    if (cleaned.length < 2 || cleaned.length > 80) return null;
    if (ignoredNames.has(cleaned.toLowerCase())) return null;
    if (selfName && cleaned.toLowerCase() === selfName.toLowerCase()) return null;
    if (/^[a-z]+(?:_[a-z]+)+$/i.test(cleaned)) return null;
    if (/^you can(?:'|’)t\b/i.test(cleaned)) return null;
    if (/[⌘⌥⇧]|ctrl|escape|arrow|keyboard/i.test(cleaned)) return null;
    if (/please wait until a host brings you into the call/i.test(cleaned)) return null;
    if (/^(turn on|turn off|leave|join|ask to join|present|settings|raise hand|more|call)/i.test(cleaned)) return null;
    return cleaned;
  }

  function isVisible(element) {
    const rect = element.getBoundingClientRect?.();
    if (!rect || rect.width <= 0 || rect.height <= 0) return false;
    const style = getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0" &&
      element.getAttribute("aria-hidden") !== "true";
  }

  function getElementStream(element) {
    try {
      if (element.srcObject instanceof MediaStream && element.srcObject.getAudioTracks().length > 0) {
        return element.srcObject;
      }
    } catch (_) {}

    for (const method of ["captureStream", "mozCaptureStream"]) {
      try {
        if (typeof element[method] === "function") {
          const stream = element[method]();
          if (stream instanceof MediaStream && stream.getAudioTracks().length > 0) return stream;
        }
      } catch (_) {}
    }
    return null;
  }

  function streamKey(stream) {
    return stream.getAudioTracks().map((track) => track.id).join("|") || stream.id;
  }

  function ensureAudioPipeline() {
    if (audioContext) return;

    audioContext = new AudioContext();
    mixDestination = audioContext.createMediaStreamDestination();
    mixSource = audioContext.createMediaStreamSource(mixDestination.stream);
    processor = audioContext.createScriptProcessor(4096, 1, 1);
    silentGain = audioContext.createGain();
    silentGain.gain.value = 0;

    processor.onaudioprocess = (event) => {
      if (audioContext.state === "suspended") audioContext.resume().catch(() => {});
      if (sessionStartAt === null) sessionStartAt = Date.now();

      const input = event.inputBuffer.getChannelData(0);
      const output = resample(input, audioContext.sampleRate, targetSampleRate);
      lastRms = rms(output);
      updateSingleParticipantFallback(lastRms);
      appendAudioSamples(output);
    };

    mixSource.connect(processor);
    processor.connect(silentGain);
    silentGain.connect(audioContext.destination);

    emit({
      type: "stream_started",
      streamId: mixedStreamId,
      source: "mixed",
      sampleRate: targetSampleRate,
      chunkMs: audioChunkMs,
      capturedAt: new Date().toISOString()
    });
  }

  function appendAudioSamples(samples) {
    if (samples.length === 0) return;
    if (pendingChunkRelativeStartMs === null) pendingChunkRelativeStartMs = relativeTimestampMs();
    pendingSamples.push(samples);
    pendingSampleCount += samples.length;

    while (pendingSampleCount >= targetChunkSamples) {
      emitAudioChunk(takePendingSamples(targetChunkSamples), false);
    }
  }

  function takePendingSamples(count) {
    const output = new Float32Array(count);
    let offset = 0;

    while (offset < count && pendingSamples.length > 0) {
      const first = pendingSamples[0];
      const needed = count - offset;
      if (first.length <= needed) {
        output.set(first, offset);
        offset += first.length;
        pendingSamples.shift();
      } else {
        output.set(first.subarray(0, needed), offset);
        pendingSamples[0] = first.subarray(needed);
        offset += needed;
      }
    }

    pendingSampleCount -= count;
    return output;
  }

  function emitAudioChunk(samples, isFinal) {
    if (!samples.length) return;
    sequence += 1;
    const chunkRelativeTimestampMs = pendingChunkRelativeStartMs ?? relativeTimestampMs();
    pendingChunkRelativeStartMs = pendingSampleCount > 0 ?
      chunkRelativeTimestampMs + Math.round((samples.length / targetSampleRate) * 1000) :
      null;

    emit({
      type: "audio_chunk",
      streamId: mixedStreamId,
      source: "mixed",
      speaker: activeSpeakers.size === 1 ? [...activeSpeakers.values()][0].speaker : null,
      activeSpeakers: [...activeSpeakers.values()],
      sampleRate: targetSampleRate,
      sourceSampleRate: audioContext.sampleRate,
      channels: 1,
      encoding: "pcm_s16le",
      sequence,
      chunkMs: audioChunkMs,
      isFinal,
      capturedAt: new Date().toISOString(),
      relativeTimestampMs: chunkRelativeTimestampMs,
      durationMs: Math.round((samples.length / targetSampleRate) * 1000),
      rms: Number(rms(samples).toFixed(6)),
      pcm: encodePcm16Base64(samples)
    });
  }

  function flushPendingAudio() {
    if (pendingSampleCount <= 0) return;
    emitAudioChunk(takePendingSamples(pendingSampleCount), true);
  }

  function connectMediaStream(stream) {
    ensureAudioPipeline();
    const key = streamKey(stream);
    if (!key || connectedStreams.has(key)) return false;

    const source = audioContext.createMediaStreamSource(stream);
    source.connect(mixDestination);
    connectedSources.push(source);
    connectedStreams.add(key);

    for (const track of stream.getAudioTracks()) {
      track.addEventListener("ended", () => connectedStreams.delete(key), { once: true });
    }

    emit({
      type: "media_stream_added",
      streamId: mixedStreamId,
      sourceStreamKey: key,
      sourceCount: connectedStreams.size,
      capturedAt: new Date().toISOString()
    });
    return true;
  }

  function scanMediaElements() {
    for (const element of document.querySelectorAll("audio, video")) {
      const stream = getElementStream(element);
      if (stream) connectMediaStream(stream);
    }
  }

  function participantElements() {
    const seen = new Set();
    const elements = [];
    for (const selector of selectors.participantSelectors) {
      for (const element of document.querySelectorAll(selector)) {
        if (!(element instanceof HTMLElement) || seen.has(element)) continue;
        seen.add(element);
        if (looksLikeParticipantContainer(element)) elements.push(element);
      }
    }
    return elements;
  }

  function looksLikeParticipantContainer(element) {
    if (element.hasAttribute("data-participant-id")) return true;
    if (element.hasAttribute("data-self-name")) return true;
    if (element.querySelector("span.notranslate")) return true;
    if (element.querySelector("[data-audio-level]")) return true;
    return selectors.speakingClasses.some((className) => element.classList.contains(className) || element.querySelector(`.${className}`));
  }

  function getParticipantId(element) {
    let id = element.getAttribute("data-participant-id");
    if (!id) id = element.getAttribute("data-self-name");
    if (!id) {
      const stableChild = element.querySelector("[jsinstance]");
      id = stableChild?.getAttribute("jsinstance");
    }
    if (!id) {
      if (!element.dataset.meetingBotGeneratedId) {
        element.dataset.meetingBotGeneratedId = `gm-id-${Math.random().toString(36).slice(2, 11)}`;
      }
      id = element.dataset.meetingBotGeneratedId;
    }
    return id;
  }

  function getParticipantName(element) {
    const explicitName = element.querySelector("span.notranslate");
    const explicitText = cleanSpeakerName(explicitName?.textContent);
    if (explicitText) return explicitText;

    for (const selector of selectors.nameSelectors) {
      const candidate = element.querySelector(selector);
      const value = candidate?.textContent || candidate?.innerText ||
        candidate?.getAttribute?.("data-self-name") || candidate?.getAttribute?.("aria-label");
      const cleaned = cleanSpeakerName(value);
      if (cleaned) return cleaned;
    }

    for (const attr of ["data-self-name", "data-participant-name", "data-name", "aria-label", "title"]) {
      const cleaned = cleanSpeakerName(element.getAttribute(attr));
      if (cleaned) return cleaned;
    }

    return null;
  }

  function hasSpeakingIndicator(element) {
    for (const selector of selectors.speakingIndicators) {
      const indicator = element.matches(selector) ? element : element.querySelector(selector);
      if (!indicator) continue;
      if (selector.includes("data-audio-level")) {
        const level = Number(indicator.getAttribute("data-audio-level") || 0);
        if (level > 0) return true;
      } else if (indicator instanceof HTMLElement && isVisible(indicator)) {
        return true;
      }
    }

    const hasSpeakingClass = selectors.speakingClasses.some((className) =>
      element.classList.contains(className) || element.querySelector(`.${className}`)
    );
    const hasSilenceClass = selectors.silenceClasses.some((className) => element.classList.contains(className));
    return hasSpeakingClass && !hasSilenceClass;
  }

  function relativeTimestampMs() {
    return sessionStartAt === null ? 0 : Date.now() - sessionStartAt;
  }

  function sendSpeakerEvent(eventType, element, method) {
    const participantId = getParticipantId(element);
    const speaker = getParticipantName(element);
    if (!speaker) return;

    if (eventType === "SPEAKER_START") {
      activeSpeakers.set(participantId, { speaker, participantId, method });
    } else {
      activeSpeakers.delete(participantId);
    }

    emit({
      type: "speaker_event",
      eventType,
      speaker,
      participantId,
      method,
      streamId: mixedStreamId,
      relativeTimestampMs: relativeTimestampMs(),
      capturedAt: new Date().toISOString()
    });
  }

  function updateParticipantSpeakingState(element, method = "dom_indicator") {
    const participantId = getParticipantId(element);
    const speaker = getParticipantName(element);
    if (!speaker) return;

    const previous = participantStates.get(participantId) || "silent";
    const speaking = hasSpeakingIndicator(element);

    if (speaking && previous !== "speaking") {
      participantStates.set(participantId, "speaking");
      sendSpeakerEvent("SPEAKER_START", element, method);
    } else if (!speaking && previous === "speaking") {
      participantStates.set(participantId, "silent");
      sendSpeakerEvent("SPEAKER_END", element, method);
    } else if (!participantStates.has(participantId)) {
      participantStates.set(participantId, speaking ? "speaking" : "silent");
    }
  }

  function observeParticipant(element) {
    if (observedParticipants.has(element)) return;
    observedParticipants.add(element);
    updateParticipantSpeakingState(element, "initial_dom_scan");
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type === "attributes") updateParticipantSpeakingState(element, "dom_mutation");
      }
    });
    observer.observe(element, {
      attributes: true,
      attributeFilter: ["class", "data-audio-level", "aria-label"],
      subtree: true
    });
  }

  function scanParticipants() {
    const elements = participantElements();
    for (const element of elements) {
      observeParticipant(element);
      updateParticipantSpeakingState(element, "dom_poll");
    }
    return elements;
  }

  function participantSnapshot() {
    return participantElements()
      .map((element) => ({
        participantId: getParticipantId(element),
        name: getParticipantName(element),
        speaking: hasSpeakingIndicator(element),
        visible: isVisible(element)
      }))
      .filter((participant) => participant.name);
  }

  function updateSingleParticipantFallback(currentRms) {
    const participants = participantSnapshot();
    if (participants.length !== 1 || activeSpeakers.size > 0) {
      if (fallbackSpeaker) endFallbackSpeaker();
      return;
    }

    const participant = participants[0];
    const now = Date.now();
    if (currentRms >= activeRmsThreshold) {
      fallbackLastActiveAt = now;
      if (!fallbackSpeaker || fallbackSpeaker.participantId !== participant.participantId) {
        if (fallbackSpeaker) endFallbackSpeaker();
        fallbackSpeaker = participant;
        activeSpeakers.set(participant.participantId, {
          speaker: participant.name,
          participantId: participant.participantId,
          method: "single_participant_audio"
        });
        emit({
          type: "speaker_event",
          eventType: "SPEAKER_START",
          speaker: participant.name,
          participantId: participant.participantId,
          method: "single_participant_audio",
          streamId: mixedStreamId,
          relativeTimestampMs: relativeTimestampMs(),
          capturedAt: new Date().toISOString()
        });
      }
    } else if (fallbackSpeaker && now - fallbackLastActiveAt >= fallbackSilenceMs) {
      endFallbackSpeaker();
    }
  }

  function endFallbackSpeaker() {
    if (!fallbackSpeaker) return;
    const participant = fallbackSpeaker;
    fallbackSpeaker = null;
    activeSpeakers.delete(participant.participantId);
    emit({
      type: "speaker_event",
      eventType: "SPEAKER_END",
      speaker: participant.name,
      participantId: participant.participantId,
      method: "single_participant_audio",
      streamId: mixedStreamId,
      relativeTimestampMs: relativeTimestampMs(),
      capturedAt: new Date().toISOString()
    });
  }

  function meetingState() {
    const text = document.body?.innerText || "";
    const controls = [...document.querySelectorAll("button,[role='button']")].map((node) =>
      node.getAttribute("aria-label") || node.textContent || ""
    );
    const inCallPatterns = /leave call|call_end|leave meeting|end call|hang.?up/i;
    const lobbyPatterns = {
      google_meet: /please wait until a host brings you into the call|someone in the call will let you in|waiting to be let in/i,
      teams: /waiting in the lobby|someone will let you in|waiting to join/i,
      zoom: /waiting for the host|please wait|the host will let you in/i
    };
    return {
      inLobby: (lobbyPatterns[platform] || lobbyPatterns.google_meet).test(text),
      inCall: controls.some((label) => inCallPatterns.test(label)) || connectedStreams.size > 0,
      mediaCount: connectedStreams.size,
      hasPeoplePanel: /in this meeting|people in this call|contributors|add others|search for people/i.test(text),
      pageUrl: location.href
    };
  }

  function resample(input, sourceRate, destinationRate) {
    if (sourceRate === destinationRate) return new Float32Array(input);
    const ratio = sourceRate / destinationRate;
    const newLength = Math.max(1, Math.round(input.length / ratio));
    const output = new Float32Array(newLength);
    for (let i = 0; i < newLength; i += 1) {
      const sourceIndex = i * ratio;
      const left = Math.floor(sourceIndex);
      const right = Math.min(input.length - 1, left + 1);
      const weight = sourceIndex - left;
      output[i] = input[left] * (1 - weight) + input[right] * weight;
    }
    return output;
  }

  function encodePcm16Base64(samples) {
    const bytes = new Uint8Array(samples.length * 2);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < samples.length; i += 1) {
      const sample = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(i * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
    }
    let binary = "";
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  }

  function rms(samples) {
    if (!samples.length) return 0;
    let sum = 0;
    for (const sample of samples) sum += sample * sample;
    return Math.sqrt(sum / samples.length);
  }

  function scan() {
    scanMediaElements();
    scanParticipants();
  }

  function installSrcObjectHook() {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "srcObject");
    if (!descriptor?.set || !descriptor?.get) return;
    Object.defineProperty(HTMLMediaElement.prototype, "srcObject", {
      configurable: true,
      enumerable: descriptor.enumerable,
      get() {
        return descriptor.get.call(this);
      },
      set(value) {
        descriptor.set.call(this, value);
        setTimeout(scan, 0);
      }
    });
  }

  function observeDom() {
    const root = document.documentElement || document.body;
    if (!root) {
      document.addEventListener("DOMContentLoaded", observeDom, { once: true });
      return;
    }
    new MutationObserver(scan).observe(root, { childList: true, subtree: true, attributes: true });
  }

  function start() {
    if (audioContext?.state === "suspended") audioContext.resume().catch(() => {});
    scan();
  }

  function debugState() {
    return {
      meetingState: meetingState(),
      participants: participantSnapshot(),
      activeSpeakers: [...activeSpeakers.values()],
      stream: {
        streamId: mixedStreamId,
        sourceCount: connectedStreams.size,
        sequence,
        rms: Number(lastRms.toFixed(6))
      }
    };
  }

  installSrcObjectHook();
  observeDom();
  document.addEventListener("play", scan, true);
  window.addEventListener("click", start, true);
  window.addEventListener("beforeunload", flushPendingAudio);
  setInterval(scan, 1000);
  setInterval(() => {
    emit({
      type: "capture_status",
      streamMode: "mixed",
      activeStreams: connectedStreams.size > 0 ? 1 : 0,
      meetingState: meetingState(),
      participants: participantSnapshot(),
      activeSpeakers: [...activeSpeakers.values()],
      streams: [{
        streamId: mixedStreamId,
        source: "mixed",
        sourceCount: connectedStreams.size,
        rms: Number(lastRms.toFixed(6)),
        sequence
      }],
      capturedAt: new Date().toISOString()
    });
  }, 5000);

  setInterval(() => {
    emit({
      type: "participant_snapshot",
      meetingState: meetingState(),
      participants: participantSnapshot(),
      activeSpeakers: [...activeSpeakers.values()],
      capturedAt: new Date().toISOString()
    });
  }, 10000);

  window.__meetingBotAudioCapture = { start, scan, debugState };
  emit({
    type: "capture_ready",
    streamMode: "mixed",
    sampleRate: targetSampleRate,
    capturedAt: new Date().toISOString()
  });
  setTimeout(start, 1000);
})();
