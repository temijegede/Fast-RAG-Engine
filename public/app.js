/**
 * Browser client for Fast-RAG-Engine.
 *
 * Flow: pick an audio source (a Chrome tab, e.g. a call, or the mic) -> hold
 * the listen button or key while the question is asked -> on release the
 * audio goes to the server, which transcribes it, searches the index and
 * streams Claude's answer back here.
 *
 * Talks to the server over:
 *   WS  /voice     audio up while held; transcript, sources, answer, timings down
 *   GET /ask?q=    Server-Sent Events, for typed questions
 *
 * All server text is rendered with textContent (never innerHTML).
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const SAMPLE_RATE = 16_000; // what Whisper expects; Chrome resamples to it for us
const MIN_HOLD_MS = 300; // shorter holds are treated as accidental taps
const MAX_HOLD_MS = 60_000; // matches the server's cap; recording stops on its own after this
const RELEASE_TAIL_MS = 150; // keep recording briefly after release so the last word isn't clipped
const KEY_STORAGE = "fast-rag:listen-key"; // localStorage entry for the chosen listen key

// ---------------------------------------------------------------------------
// Page elements
// ---------------------------------------------------------------------------

const $ = (id) => document.getElementById(id);
const els = {
  status: $("status"),
  connectSource: $("connect-source"),
  sourceLabel: $("source-label"),
  meterBar: $("meter").firstElementChild,
  listen: $("listen"),
  keyLabel: $("key-label"),
  rebind: $("rebind"),
  askForm: $("ask-form"),
  askInput: $("ask-input"),
  heard: $("heard"),
  answer: $("answer"),
  error: $("error"),
  sources: $("sources"),
  timings: $("timings"),
};

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const state = {
  ws: null, // WebSocket to /voice
  retryMs: 500, // reconnect delay, doubled on each failure
  audioContext: null, // created on first source connect (needs a user gesture)
  stream: null, // the MediaStream from getDisplayMedia / getUserMedia
  nodes: [], // audio graph for the current source, so it can be torn down
  worklet: null, // the recorder AudioWorkletNode
  holding: null, // "pointer" | "key" | null: what started the current hold
  holdId: 0, // increments per hold, so stale timers can tell they're stale
  holdStartedAt: 0,
  maxHoldTimer: 0,
  recording: false, // true while audio is being sent to the server
  stopping: false, // released; waiting for the worklet's final partial batch
  eventSource: null, // the in-flight typed question, if any
  listenKey: localStorage.getItem(KEY_STORAGE) || "Space",
  rebinding: false, // true while waiting for the user to press a new key
};

// ---------------------------------------------------------------------------
// Output rendering
// ---------------------------------------------------------------------------

function clearOutput() {
  els.heard.textContent = "";
  els.answer.textContent = "";
  els.answer.classList.remove("muted");
  els.error.textContent = "";
  els.sources.replaceChildren();
  els.timings.textContent = "";
}

/** Grey placeholder text in the answer area. */
function showHint(text) {
  els.answer.textContent = text;
  els.answer.classList.add("muted");
}

function showSources(sources) {
  els.sources.replaceChildren(
    ...sources.map(({ source, section, score }) => {
      const li = document.createElement("li");
      li.textContent = `${source}${section ? ` › ${section}` : ""} (${score.toFixed(2)})`;
      return li;
    }),
  );
}

function showTimings(t, stopReason) {
  const parts = [];
  if (t.transcribeMs !== undefined) {
    parts.push(`${(t.audioMs / 1000).toFixed(1)} s of audio transcribed in ${t.transcribeMs} ms`);
  } else {
    parts.push(`search ${t.searchMs} ms`);
  }
  if (t.ttftMs !== null) parts.push(`first word after ${t.ttftMs} ms`);
  parts.push(`done after ${t.totalMs} ms`);
  if (stopReason === "max_tokens") parts.push("answer was cut off");
  if (stopReason === "refusal") parts.push("Claude declined to answer");
  els.timings.textContent = parts.join(" · ");
}

/** One handler for every server event, whether it came over /voice or /ask. */
function handleServerEvent(msg) {
  switch (msg.type) {
    case "transcript":
      els.heard.textContent = `“${msg.text}”`;
      break;
    case "sources":
      showSources(msg.sources);
      break;
    case "delta":
      els.answer.textContent += msg.text;
      break;
    case "done":
      showTimings(msg.timings, msg.stopReason);
      setListenState("idle");
      break;
    case "error":
      els.error.textContent = msg.message;
      if (els.heard.textContent === "Transcribing…") els.heard.textContent = "";
      setListenState("idle");
      break;
  }
}

// ---------------------------------------------------------------------------
// Listen button appearance
// ---------------------------------------------------------------------------

function keyName(code) {
  if (code.startsWith("Key")) return code.slice(3); // KeyF -> F
  if (code.startsWith("Digit")) return code.slice(5); // Digit1 -> 1
  return code; // Space, F8, ArrowUp, ...
}

/** idle: ready · recording: button/key held · busy: transcribing or answering */
function setListenState(mode) {
  els.listen.classList.toggle("recording", mode === "recording");
  els.listen.classList.toggle("busy", mode === "busy");
  els.listen.textContent = {
    idle: `Hold to listen (${keyName(state.listenKey)})`,
    recording: "Listening… release to ask",
    busy: "Answering… hold again for a new question",
  }[mode];
}

/** The button works only with a source connected and the server reachable. */
function updateListenEnabled() {
  const wsOpen = state.ws?.readyState === WebSocket.OPEN;
  els.listen.disabled = !(wsOpen && state.worklet);
  els.listen.title = !state.worklet
    ? "Connect an audio source first"
    : !wsOpen
      ? "Waiting for the server"
      : "";
}

// ---------------------------------------------------------------------------
// Audio source: Chrome tab or microphone
// ---------------------------------------------------------------------------

function selectedSourceKind() {
  return document.querySelector('input[name="source"]:checked').value;
}

for (const radio of document.querySelectorAll('input[name="source"]')) {
  radio.addEventListener("change", () => {
    els.connectSource.textContent =
      selectedSourceKind() === "tab" ? "Choose tab…" : "Use microphone";
  });
}

els.connectSource.addEventListener("click", connectSource);

/** Ask Chrome for the chosen source. Done once per session, not per question. */
async function connectSource() {
  const kind = selectedSourceKind();
  disconnectSource();
  els.error.textContent = "";
  try {
    let stream;
    if (kind === "tab") {
      // Chrome only shares audio together with video, so video is requested
      // and simply not used. The options steer the picker towards tabs.
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { displaySurface: "browser" },
        audio: { suppressLocalAudioPlayback: false }, // you still hear the call
        selfBrowserSurface: "exclude", // don't offer this app's own tab
        monitorTypeSurfaces: "exclude", // no whole-screen option
        systemAudio: "exclude",
        surfaceSwitching: "include",
      });
      if (stream.getAudioTracks().length === 0) {
        for (const track of stream.getTracks()) track.stop();
        throw new Error(
          "No tab audio was shared. Choose the tab again and turn on “Also share tab audio”.",
        );
      }
    } else {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      });
    }
    await attachStream(stream, kind);
  } catch (err) {
    els.error.textContent =
      err.name === "NotAllowedError" ? "Sharing was cancelled or blocked." : err.message;
  }
}

/** Route the stream through the recorder worklet: source -> worklet -> (silent) output. */
async function attachStream(stream, kind) {
  if (!state.audioContext) {
    // Running the context at 16 kHz makes Chrome resample for us.
    state.audioContext = new AudioContext({ sampleRate: SAMPLE_RATE });
    await state.audioContext.audioWorklet.addModule("/recorder-worklet.js");
  }
  const ctx = state.audioContext;
  await ctx.resume();

  const source = ctx.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
  const worklet = new AudioWorkletNode(ctx, "recorder");
  // The worklet must reach the speakers to be scheduled, but at zero volume:
  // playing the captured audio back would echo the call.
  const mute = ctx.createGain();
  mute.gain.value = 0;
  source.connect(worklet).connect(mute).connect(ctx.destination);
  worklet.port.onmessage = (event) => onSamples(event.data);

  state.stream = stream;
  state.nodes = [source, worklet, mute];
  state.worklet = worklet;

  const audioTrack = stream.getAudioTracks()[0];
  // The user can end sharing from Chrome's own "Stop sharing" bar.
  audioTrack.addEventListener("ended", () => {
    disconnectSource();
    els.sourceLabel.textContent = "Sharing stopped. Choose a source again.";
  });
  els.sourceLabel.textContent =
    kind === "tab" ? "Listening source: shared tab" : `Listening source: ${audioTrack.label}`;
  els.sourceLabel.classList.remove("muted");
  updateListenEnabled();
}

function disconnectSource() {
  if (state.holding) cancelHold();
  for (const node of state.nodes) node.disconnect();
  for (const track of state.stream?.getTracks() ?? []) track.stop();
  state.nodes = [];
  state.stream = null;
  state.worklet = null;
  els.meterBar.style.width = "0";
  els.sourceLabel.textContent = "No source connected.";
  els.sourceLabel.classList.add("muted");
  updateListenEnabled();
}

/** Each ~128 ms batch from the worklet: update the meter, forward if recording. */
function onSamples({ samples, flushed }) {
  // Level meter, so a silent source (e.g. tab audio not shared) is obvious.
  let sum = 0;
  for (const s of samples) sum += s * s;
  const rms = samples.length ? Math.sqrt(sum / samples.length) : 0;
  els.meterBar.style.width = `${Math.min(100, rms * 400)}%`;

  if (state.recording && samples.length) state.ws?.send(samples.buffer);

  // The final partial batch after release has arrived: now the utterance is complete.
  if (flushed && state.stopping) {
    state.stopping = false;
    state.recording = false;
    send({ type: "stop" });
  }
}

// ---------------------------------------------------------------------------
// Hold to listen: shared by the button and the key
// ---------------------------------------------------------------------------

function startHold(by) {
  if (state.holding || els.listen.disabled) return;
  closeTypedQuestion();
  state.holding = by;
  state.holdId += 1;
  state.stopping = false;
  state.holdStartedAt = performance.now();
  state.maxHoldTimer = setTimeout(() => endHold(by), MAX_HOLD_MS);

  clearOutput();
  send({ type: "start" }); // also cancels an answer still streaming
  state.recording = true;
  setListenState("recording");
}

function endHold(by) {
  if (state.holding !== by) return; // e.g. key released after the mouse ended the hold
  state.holding = null;
  clearTimeout(state.maxHoldTimer);

  if (performance.now() - state.holdStartedAt < MIN_HOLD_MS) {
    state.recording = false;
    send({ type: "cancel" });
    setListenState("idle");
    showHint("Hold a little longer: keep it held while the question is asked.");
    return;
  }

  setListenState("busy");
  els.heard.textContent = "Transcribing…";
  // Keep capturing for a moment, then ask the worklet for its partial batch;
  // "stop" is sent when that batch arrives (see onSamples).
  const id = state.holdId;
  setTimeout(() => {
    if (state.holdId !== id) return; // a new hold started meanwhile
    state.stopping = true;
    if (state.worklet) state.worklet.port.postMessage("flush");
    else onSamples({ samples: new Float32Array(0), flushed: true }); // source vanished: stop now
  }, RELEASE_TAIL_MS);
}

/** Drop the current hold without asking anything (source or connection lost). */
function cancelHold() {
  state.holding = null;
  state.recording = false;
  state.stopping = false;
  clearTimeout(state.maxHoldTimer);
  send({ type: "cancel" });
  setListenState("idle");
}

// Mouse / touch: hold the button. Pointer capture keeps the release event
// coming to the button even if the pointer slides off it.
els.listen.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  els.listen.setPointerCapture(event.pointerId);
  startHold("pointer");
});
els.listen.addEventListener("pointerup", () => endHold("pointer"));
els.listen.addEventListener("pointercancel", () => endHold("pointer"));
els.listen.addEventListener("contextmenu", (event) => event.preventDefault()); // long-press menu on touch

// ---------------------------------------------------------------------------
// Keyboard: hold the listen key (rebindable, saved in this browser)
// ---------------------------------------------------------------------------
//
// Note: a web page only receives keys while its tab is focused, so the key
// won't work while you're typing in the call's tab. Keep this page in its own
// window beside the call and click into it first.

/** True when the key press is meant for a text box, not for listening. */
function isTyping(target) {
  return (
    target instanceof Element &&
    target.closest('input[type="text"], textarea, select, [contenteditable="true"]')
  );
}

document.addEventListener("keydown", (event) => {
  if (state.rebinding) {
    event.preventDefault();
    finishRebind(event.code);
    return;
  }
  if (event.code !== state.listenKey || isTyping(event.target)) return;
  event.preventDefault(); // e.g. stop Space from scrolling or clicking a focused button
  if (!event.repeat) startHold("key"); // ignore auto-repeat while the key is held
});

document.addEventListener("keyup", (event) => {
  if (event.code !== state.listenKey) return;
  event.preventDefault();
  endHold("key");
});

// If the window loses focus mid-hold, the key-up goes elsewhere: treat it as a release.
window.addEventListener("blur", () => endHold("key"));

els.rebind.addEventListener("click", () => {
  state.rebinding = true;
  els.rebind.textContent = "Press a key… (Esc cancels)";
});

function finishRebind(code) {
  state.rebinding = false;
  els.rebind.textContent = "Change key";
  els.rebind.blur(); // so a Space/Enter key doesn't re-click the button
  if (code !== "Escape") {
    state.listenKey = code;
    localStorage.setItem(KEY_STORAGE, code);
  }
  renderKeyLabel();
}

function renderKeyLabel() {
  els.keyLabel.textContent = keyName(state.listenKey);
  if (!state.holding) setListenState("idle");
}

// ---------------------------------------------------------------------------
// Server connection: /voice WebSocket, reconnecting automatically
// ---------------------------------------------------------------------------

function connect() {
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${scheme}://${location.host}/voice`);
  ws.binaryType = "arraybuffer";

  ws.addEventListener("open", () => {
    state.retryMs = 500;
    els.status.textContent = "Connected";
    els.status.classList.add("connected");
    updateListenEnabled();
  });
  ws.addEventListener("message", (event) => handleServerEvent(JSON.parse(event.data)));
  ws.addEventListener("close", () => {
    state.ws = null;
    els.status.textContent = "Reconnecting…";
    els.status.classList.remove("connected");
    if (state.holding || state.stopping) {
      cancelHold();
      els.error.textContent = "Lost the connection to the server mid-question.";
    }
    updateListenEnabled();
    setTimeout(connect, state.retryMs);
    state.retryMs = Math.min(state.retryMs * 2, 8000);
  });

  state.ws = ws;
}

/** Send a control message, if connected. */
function send(msg) {
  if (state.ws?.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(msg));
}

// ---------------------------------------------------------------------------
// Typed questions: /ask over Server-Sent Events
// ---------------------------------------------------------------------------

function closeTypedQuestion() {
  state.eventSource?.close(); // closing also makes the server cancel Claude
  state.eventSource = null;
}

els.askForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const q = els.askInput.value.trim();
  if (!q) return;

  closeTypedQuestion();
  send({ type: "cancel" }); // stop any spoken question still being answered
  clearOutput();
  els.heard.textContent = `“${q}”`;
  setListenState("busy");

  const es = new EventSource(`/ask?q=${encodeURIComponent(q)}`);
  state.eventSource = es;
  es.addEventListener("sources", (e) =>
    handleServerEvent({ type: "sources", sources: JSON.parse(e.data) }),
  );
  es.addEventListener("message", (e) =>
    handleServerEvent({ type: "delta", text: JSON.parse(e.data).delta }),
  );
  es.addEventListener("done", (e) => {
    closeTypedQuestion(); // otherwise EventSource reconnects and asks again
    handleServerEvent({ type: "done", ...JSON.parse(e.data) });
  });
  // Fires both for the server's own "event: error" (has data) and for a
  // dropped connection (no data).
  es.addEventListener("error", (e) => {
    closeTypedQuestion();
    const message = e.data ? JSON.parse(e.data).message : "Lost the connection to the server.";
    handleServerEvent({ type: "error", message });
  });
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

renderKeyLabel();
updateListenEnabled();
connect();
