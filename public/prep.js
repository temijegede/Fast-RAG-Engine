/**
 * The Prep page (prep.html): job applications → interview notes.
 *
 * Views, chosen by the URL hash:
 *   #            every application, with what state its notes are in
 *   #<job key>   one application: draft, edit, publish, make live
 *
 * A draft runs on the server for a minute or more; this page polls
 * GET /api/prep/<key> every few seconds and shows each web search as it
 * happens. Everything from the server is put on the page with textContent,
 * never as HTML: notes and adverts are text written by other people.
 */

const $ = (id) => document.getElementById(id);
const MARKER = "[to confirm:";
const POLL_MS = 3000;

/** The application on screen, and whether its textarea has unsaved edits. */
let current = null;
let dirty = false;
let pollTimer = null;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Call the API. Changes are always JSON (the server refuses anything else). */
async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    // empty or not JSON
  }
  return { ok: res.ok, status: res.status, data };
}

function show(el, visible) {
  el.classList.toggle("hidden", !visible);
}

function say(text, isError = false) {
  const box = $("message");
  box.textContent = text;
  box.classList.toggle("error", isError);
  show(box, Boolean(text));
}

const countMarkers = (text) => text.split(MARKER).length - 1;
const day = (iso) => (iso ? iso.slice(0, 10) : "");

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** The small labels shown on a card and on the detail page. */
function badges(job) {
  const out = [];
  if (job.progress?.state === "running") out.push(["Drafting…", "running"]);
  if (job.progress?.state === "failed") out.push(["Draft failed", "warn"]);
  if (job.live) out.push(["Live", "live"]);
  if (job.draft) {
    out.push(
      job.draft.todo > 0
        ? [`Draft: ${job.draft.todo} to confirm`, "todo"]
        : ["Draft ready", "live"],
    );
  }
  if (job.archived && !job.live) out.push(["Earlier notes", ""]);
  if (job.client_named_since_draft) out.push(["Client named: re-draft", "warn"]);
  if (job.recruiter && !job.recruiter.client_disclosed) out.push(["Client not named", ""]);
  if (!job.has_cv) out.push(["No cv.md", "warn"]);
  return out;
}

function renderBadges(container, job) {
  container.replaceChildren(
    ...badges(job).map(([text, kind]) => el("span", `badge ${kind}`.trim(), text)),
  );
}

// ---------------------------------------------------------------------------
// List view
// ---------------------------------------------------------------------------

async function showList() {
  current = null;
  stopPolling();
  show($("list-view"), true);
  show($("detail-view"), false);
  const { ok, data } = await api("GET", "/api/prep");
  if (!ok) return say(data.error ?? "Couldn't load the applications.", true);
  say(
    data.archive_configured
      ? ""
      : "JOB_ARCHIVE_DIR isn't set on the server, so there are no applications to list.",
    !data.archive_configured,
  );

  const liveJob = data.jobs.find((j) => j.live);
  $("live-line").textContent = liveJob
    ? `Live now: ${liveJob.title} · ${liveJob.employer}`
    : data.live.length > 0
      ? `Live now: ${data.live.join(", ")} (not a job application)`
      : "No notes are live.";

  const cards = data.jobs.map((job) => {
    const card = el("button", "job");
    card.append(
      el("div", "title", job.title),
      el(
        "div",
        "small muted",
        [job.employer, job.status, `approved ${day(job.approved_at)}`].filter(Boolean).join(" · "),
      ),
    );
    const b = el("div", "badges");
    renderBadges(b, job);
    card.append(b);
    card.addEventListener("click", () => {
      location.hash = job.job_key;
    });
    return card;
  });
  $("jobs").replaceChildren(
    ...(cards.length > 0 ? cards : [el("p", "muted", "No archived applications yet.")]),
  );
}

// ---------------------------------------------------------------------------
// Detail view
// ---------------------------------------------------------------------------

/** Load one application. `fresh` replaces the textarea (never while you have unsaved edits). */
async function showDetail(key, fresh = true) {
  show($("list-view"), false);
  show($("detail-view"), true);
  const { ok, data: job } = await api("GET", `/api/prep/${key}`);
  if (!ok) return say(job.error ?? "Couldn't load this application.", true);
  current = job;

  $("d-title").textContent = `${job.title} · ${job.employer}`;
  $("d-facts").textContent = [
    job.location,
    job.status,
    `approved ${day(job.approved_at)}`,
    job.score === null ? "" : `score ${job.score}`,
  ]
    .filter(Boolean)
    .join(" · ");
  renderBadges($("d-badges"), job);

  $("d-hint").textContent = job.client_named_since_draft
    ? "The recruiter has named the client since this draft. Re-draft to research them."
    : job.recruiter && !job.recruiter.client_disclosed
      ? "Client not named: the notes won't name an employer. Possible clients are listed separately and never indexed. Send /client in Telegram once you know."
      : "";

  const running = job.progress?.state === "running";
  $("draft").textContent = job.draft ? "Re-draft" : "Draft notes";
  $("draft").disabled = running;
  show($("activate"), job.archived && !job.live);
  $("d-cost").textContent = job.run
    ? `Last draft ${day(job.run.finished_at)} with ${job.run.model}${
        job.run.cost_usd === null ? "" : `, about $${job.run.cost_usd.toFixed(2)}`
      }.`
    : "";

  // Progress while drafting, or the error if it failed.
  show($("progress"), running);
  if (running) {
    const secs = Math.round((Date.now() - Date.parse(job.progress.started_at)) / 1000);
    $("elapsed").textContent = `${secs} s · ${job.progress.searches.length} search(es) so far`;
    $("searches").replaceChildren(...job.progress.searches.map((q) => el("li", "", q)));
    startPolling(key);
  } else {
    stopPolling();
    if (job.progress?.state === "failed") say(`The draft failed: ${job.progress.error}`, true);
  }

  // The draft, editable.
  const hasDraft = job.draft_notes !== null && !running;
  show($("editor"), hasDraft);
  if (hasDraft && (fresh || !dirty)) {
    $("notes").value = job.draft_notes;
    dirty = false;
  }
  updateTodo();

  // Live notes, read-only, when there's no draft to edit.
  show($("live"), job.live_notes !== null && !hasDraft);
  $("live-notes").textContent = job.live_notes ?? "";

  show($("candidates"), Boolean(job.candidates));
  $("candidates-text").textContent = job.candidates ?? "";
  show($("sources"), job.sources.length > 0);
  $("sources-list").replaceChildren(
    ...job.sources.map((s) => {
      const li = el("li");
      const a = el("a", "", s.title || s.url);
      a.href = s.url;
      a.target = "_blank";
      a.rel = "noreferrer noopener";
      li.append(a);
      return li;
    }),
  );
}

function updateTodo() {
  const n = countMarkers($("notes").value);
  $("todo").textContent = n > 0 ? `${n} to confirm` : "All confirmed";
  $("todo").style.color = n > 0 ? "var(--warn)" : "var(--ok)";
  $("publish").textContent = n > 0 ? "Publish anyway…" : "Publish";
}

// ---------------------------------------------------------------------------
// Polling while a draft runs
// ---------------------------------------------------------------------------

function startPolling(key) {
  if (pollTimer) return;
  pollTimer = setInterval(async () => {
    const { data } = await api("GET", `/api/prep/${key}`);
    if (data.progress?.state === "running") {
      const secs = Math.round((Date.now() - Date.parse(data.progress.started_at)) / 1000);
      $("elapsed").textContent = `${secs} s · ${data.progress.searches.length} search(es) so far`;
      $("searches").replaceChildren(...data.progress.searches.map((q) => el("li", "", q)));
      return;
    }
    stopPolling();
    if (!data.progress) say("Draft ready. Read it, fill every [to confirm: …], then publish.");
    await showDetail(key, true);
  }, POLL_MS);
}

function stopPolling() {
  clearInterval(pollTimer);
  pollTimer = null;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

$("draft").addEventListener("click", async () => {
  if (!current) return;
  const replacing = current.draft !== null;
  const ok = confirm(
    replacing
      ? "Replace the current draft, and any edits in it, with a new one? This is a new billed call."
      : "Draft notes for this role? One Claude call with web search (roughly $0.30 to $0.60).",
  );
  if (!ok) return;
  say("");
  const res = await api("POST", `/api/prep/${current.job_key}/draft`, { force: replacing });
  if (!res.ok) return say(res.data.message ?? res.data.error ?? "Couldn't start the draft.", true);
  dirty = false;
  await showDetail(current.job_key, true);
});

$("notes").addEventListener("input", () => {
  dirty = true;
  updateTodo();
});

$("next").addEventListener("click", () => {
  const box = $("notes");
  const text = box.value;
  let at = text.indexOf(MARKER, box.selectionEnd);
  if (at < 0) at = text.indexOf(MARKER); // wrap round
  if (at < 0) return say("No [to confirm: …] left.");
  const end = text.indexOf("]", at);
  box.focus();
  box.setSelectionRange(at, end < 0 ? at + MARKER.length : end + 1);
});

async function save() {
  const res = await api("PUT", `/api/prep/${current.job_key}/notes`, { notes: $("notes").value });
  if (!res.ok) {
    say(res.data.message ?? res.data.error ?? "Couldn't save.", true);
    return false;
  }
  dirty = false;
  return true;
}

$("save").addEventListener("click", async () => {
  if (current && (await save())) say("Saved.");
});

$("publish").addEventListener("click", async () => {
  if (!current) return;
  if (dirty && !(await save())) return;
  const todo = countMarkers($("notes").value);
  if (
    todo > 0 &&
    !confirm(`${todo} [to confirm: …] left. Publish anyway, with them in the index?`)
  ) {
    return;
  }
  say("Publishing and rebuilding the index…");
  $("publish").disabled = true;
  const res = await api("POST", `/api/prep/${current.job_key}/publish`, { force: todo > 0 });
  $("publish").disabled = false;
  if (!res.ok) return say(res.data.message ?? res.data.error ?? "Couldn't publish.", true);
  say(
    `Published: these notes are live${res.data.archived ? ", and the previous ones were archived" : ""}.`,
  );
  await showDetail(current.job_key, true);
});

$("activate").addEventListener("click", async () => {
  if (!current) return;
  say("Making these notes live and rebuilding the index…");
  const res = await api("POST", `/api/prep/${current.job_key}/activate`, {});
  if (!res.ok) return say(res.data.message ?? res.data.error ?? "Couldn't make them live.", true);
  say("These notes are live again.");
  await showDetail(current.job_key, true);
});

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

function route() {
  const key = location.hash.slice(1);
  // Already on this application (e.g. the hash put back below): keep the edits.
  if (current && current.job_key === key) return;
  if (dirty && current && !confirm("Leave without saving your edits?")) {
    location.hash = current.job_key;
    return;
  }
  dirty = false;
  say("");
  if (/^[a-f0-9]{40}$/.test(key)) showDetail(key, true);
  else showList();
}

window.addEventListener("hashchange", route);
window.addEventListener("beforeunload", (e) => {
  if (dirty) e.preventDefault();
});
route();
