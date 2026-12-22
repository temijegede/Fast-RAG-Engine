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
 * Every question and answer stacks in the session log, which scrolls to the
 * newest unless you've scrolled up to read. The session is kept in this
 * browser (it survives a reload) and saved by the server to
 * data/sessions/<id>.md; Download gives the same Markdown.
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
const SESSION_STORAGE = "fast-rag:session"; // localStorage entry for the current session
const STICK_PX = 60; // within this of the bottom, the log follows new text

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
  hint: $("hint"),
  error: $("error"),
  log: $("log"),
  sessionLabel: $("session-label"),
  download: $("download"),
  newSession: $("new-session"),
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
// Session: the stacked questions and answers
// ---------------------------------------------------------------------------
//
// A session is { id, startedAt, turns[] }. Each turn is
// { q, a, via, sources, timings, error, interrupted, done } plus, while on
// screen, its DOM nodes (not saved). The current turn is the last one.

/** "2026-12-22-140512-k3f9": local start time + random suffix (the server checks this shape). */
function newSessionId(now = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  const suffix = Math.random().toString(36).slice(2, 6).padEnd(4, "0");
  return `${stamp}-${suffix}`;
}

function loadSession() {
  try {
    const saved = JSON.parse(localStorage.getItem(SESSION_STORAGE));
    if (saved?.id && Array.isArray(saved.turns)) return saved;
  } catch {
    // corrupt or missing: start fresh
  }
  return { id: newSessionId(), startedAt: new Date().toISOString(), turns: [] };
}

const session = loadSession();
let current = null; // the turn being answered, if any

function saveSession() {
  const turns = session.turns.map(({ nodes, ...t }) => t);
  try {
    localStorage.setItem(SESSION_STORAGE, JSON.stringify({ ...session, turns }));
  } catch {
    // storage full: the server copy still has it
  }
  renderSessionLabel();
}

function renderSessionLabel() {
  const started = new Date(session.startedAt).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
  const n = session.turns.length;
  els.sessionLabel.textContent = `Started ${started} · ${n} question${n === 1 ? "" : "s"}`;
  els.download.disabled = n === 0;
  if (n === 0 && !els.log.querySelector(".turn")) {
    els.log.replaceChildren(
      el("p", "muted", "Hold the button (or the listen key) while the question is asked."),
    );
  }
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Run `change`, then keep the log pinned to the bottom if it was already there. */
function updateLog(change) {
  const log = els.log;
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < STICK_PX;
  change();
  if (atBottom) log.scrollTop = log.scrollHeight;
}

/** Build a turn's nodes and add them to the log. */
function mountTurn(turn) {
  const nodes = {
    root: el("div", "turn"),
    q: el("p", "q"),
    a: el("div", "a"),
    err: el("p", "err"),
    meta: el("div", "meta"),
  };
  nodes.root.append(nodes.q, nodes.a, nodes.err, nodes.meta);
  turn.nodes = nodes;
  els.log.querySelector(":scope > p.muted")?.remove(); // the empty-log hint
  els.log.append(nodes.root);
  renderTurn(turn);
}

function renderTurn(turn) {
  const n = turn.nodes;
  n.q.textContent = turn.q ? `“${turn.q}”` : "Transcribing…";
  n.q.classList.toggle("muted", !turn.q);
  n.a.textContent = turn.a;
  if (turn.interrupted)
    n.a.append(el("span", "cut", turn.a ? " … (interrupted)" : "(interrupted)"));
  n.err.textContent = turn.error ?? "";
  n.meta.replaceChildren();
  const line = [turn.via, turn.timings].filter(Boolean).join(" · ");
  if (turn.sources?.length) {
    const details = el("details");
    details.append(el("summary", "", line ? `${line} · sources` : "sources"));
    const list = el("ol");
    for (const { source, section, score } of turn.sources) {
      list.append(el("li", "", `${source}${section ? ` › ${section}` : ""} (${score.toFixed(2)})`));
    }
    details.append(list);
    n.meta.append(details);
  } else if (line) {
    n.meta.textContent = line;
  }
}

/** Start a new turn at the bottom of the log. `q` is null until a spoken question is transcribed. */
function startTurn(via, q) {
  interruptCurrent();
  const turn = {
    q,
    a: "",
    via,
    sources: [],
    timings: "",
    error: null,
    interrupted: false,
    done: false,
  };
  session.turns.push(turn);
  current = turn;
  updateLog(() => mountTurn(turn));
  return turn;
}

/** A newer question cancels the answer still streaming: say so on that turn. */
function interruptCurrent() {
  if (!current || current.done) return;
  current.done = true;
  if (current.q) {
    current.interrupted = true;
    renderTurn(current);
  } else {
    dropTurn(current); // never got as far as a question
  }
  current = null;
  saveSession();
}

function dropTurn(turn) {
  turn.nodes?.root.remove();
  session.turns = session.turns.filter((t) => t !== turn);
  if (current === turn) current = null;
  saveSession();
}

function timingText(t, stopReason) {
  const parts = [];
  if (t.transcribeMs !== undefined) {
    parts.push(`${(t.audioMs / 1000).toFixed(1)} s of audio, transcribed in ${t.transcribeMs} ms`);
  } else {
    parts.push(`search ${t.searchMs} ms`);
  }
  if (t.ttftMs !== null) parts.push(`first word after ${t.ttftMs} ms`);
  parts.push(`done after ${t.totalMs} ms`);
  if (stopReason === "max_tokens") parts.push("answer was cut off");
  if (stopReason === "refusal") parts.push("Claude declined to answer");
  return parts.join(" · ");
}

/** One handler for every server event, whether it came over /voice or /ask. */
function handleServerEvent(msg) {
  const turn = current;
  switch (msg.type) {
    case "transcript":
      if (!turn) return;
      turn.q = msg.text;
      updateLog(() => renderTurn(turn));
      break;
    case "sources":
      if (!turn) return;
      turn.sources = msg.sources;
      break;
    case "delta":
      if (!turn) return;
      turn.a += msg.text;
      updateLog(() => {
        turn.nodes.a.textContent = turn.a;
      });
      break;
    case "done":
      if (turn) {
        turn.timings = timingText(msg.timings, msg.stopReason);
        turn.done = true;
        updateLog(() => renderTurn(turn));
        current = null;
        saveSession();
      }
      setListenState("idle");
      break;
    case "error":
      if (turn?.q) {
        turn.error = msg.message;
        turn.done = true;
        updateLog(() => renderTurn(turn));
        current = null;
        saveSession();
      } else {
        // Nothing was heard (or no question yet): no turn, just the message.
        if (turn) dropTurn(turn);
        els.error.textContent = msg.message;
      }
      setListenState("idle");
      break;
  }
}

// ---------------------------------------------------------------------------
// Session buttons: download, new session
// ---------------------------------------------------------------------------

/** The session as Markdown: the same shape the server saves. */
function sessionMarkdown() {
  const started = new Date(session.startedAt);
  const lines = [`# Interview session, ${started.toLocaleString()}`, ""];
  for (const t of session.turns) {
    if (!t.q) continue;
    const meta = [t.via, t.interrupted ? "interrupted" : ""].filter(Boolean).join(" · ");
    lines.push(`## ${t.q.replace(/\s+/g, " ")}`, "", t.a.trim() || t.error || "(no answer)", "");
    if (meta) lines.push(`_${meta}_`, "");
  }
  return lines.join("\n");
}

els.download.addEventListener("click", () => {
  const blob = new Blob([sessionMarkdown()], { type: "text/markdown" });
  const link = el("a");
  link.href = URL.createObjectURL(blob);
  link.download = `interview-session-${session.id}.md`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
});

els.newSession.addEventListener("click", () => {
  if (
    session.turns.length > 0 &&
    !confirm("Start a new session? This one stays saved on the server.")
  ) {
    return;
  }
  interruptCurrent();
  closeTypedQuestion();
  send({ type: "cancel" });
  session.id = newSessionId();
  session.startedAt = new Date().toISOString();
  session.turns = [];
  current = null;
  els.log.replaceChildren();
  els.error.textContent = "";
  els.hint.textContent = "";
  saveSession();
  setListenState("idle");
});

// Closing or reloading the page mid-answer cuts that answer off: record it as
// interrupted before the connection's own error arrives.
window.addEventListener("pagehide", () => {
  closeTypedQuestion();
  interruptCurrent();
});

/** Put a saved session back on screen after a reload. */
function restoreSession() {
  for (const turn of session.turns) {
    // Anything still streaming when the page closed was cut off.
    if (!turn.done) {
      turn.done = true;
      turn.interrupted = Boolean(turn.q);
    }
    mountTurn(turn);
  }
  session.turns = session.turns.filter((t) => t.q);
  els.log.scrollTop = els.log.scrollHeight;
  saveSession();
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
    send({ type: "stop", session: session.id });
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

  els.error.textContent = "";
  els.hint.textContent = "";
  interruptCurrent();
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
    els.hint.textContent = "Hold a little longer: keep it held while the question is asked.";
    return;
  }

  setListenState("busy");
  startTurn("spoken", null);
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
    // A spoken answer still streaming is cut off with the connection.
    if (current?.via === "spoken") {
      interruptCurrent();
      setListenState("idle");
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
  els.error.textContent = "";
  els.hint.textContent = "";
  els.askInput.value = ""; // the question now lives in the log
  startTurn("typed", q);
  setListenState("busy");

  const params = new URLSearchParams({ q, session: session.id });
  const es = new EventSource(`/ask?${params}`);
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
restoreSession();
connect();
