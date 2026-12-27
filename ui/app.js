// Draws the page from the list of runs, which the server sends again whenever something changes.

let runs = null;
let repos = [];
let claudeDefault = "Claude Code settings";
let harnesses = [];
const catalogs = new Map();
const catalogRequests = new Set();
const drafts = {}; // Text typed but not sent yet, so that redrawing never loses it.
const ticketEdits = {};
const planEdits = {};
const refinementEdits = {};
const agentEdits = {};
let intakeReady = false;
const lastDrawn = {};
let justApproved = null;

const $ = (id) => document.getElementById(id);
const chosen = () => runs.find((run) => run.id === location.hash.slice(1));
const defaultAgent = () => ({ harness: "claude", model: "" });
const agentFor = (run, phase) =>
  (agentEdits[run.id + phase] ??= { ...(run[phase + "Agent"] ?? defaultAgent()) });

const statusText = {
  refining: "Refining the ticket",
  refinement: "Review the ticket",
  planning: "Writing the plan",
  waiting: "Waiting for you",
  approved: "Plan approved",
  failed: "Stopped",
};

/** Text always goes in as text, never as HTML, because tickets and plans can contain anything. */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (name.startsWith("on")) node.addEventListener(name.slice(2), value);
    else if (name in node && name !== "list") node[name] = value;
    else node.setAttribute(name, value);
  }
  node.append(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
  return node;
}

// ---- Talking to the server

async function post(path, body = {}) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => null);
  if (!response) throw new Error("The factory isn't running. Start it again with npm start.");
  const result = await response.json();
  if (!response.ok) throw new Error(result.problem);
  return result;
}

/** Runs an action from a button or form, and shows any problem next to it. */
function doing(action) {
  return async (event) => {
    event.preventDefault();
    const box = event.currentTarget.closest("form, .decision, .desk, section");
    box.querySelector(".problem.now")?.remove();
    try {
      await action(event);
    } catch (error) {
      box.append(el("p", { className: "problem now", role: "alert" }, error.message));
    }
  };
}

const events = new EventSource("/api/events");
events.onmessage = ({ data }) => {
  const before = runs;
  runs = JSON.parse(data);
  $("offline").hidden = true;
  let finishedWork = false;
  for (const run of runs) {
    const old = before?.find(({ id }) => id === run.id);
    if (run.status === "refining" && old?.status !== "refining") delete refinementEdits[run.id];
    if (old && old.status !== run.status) $("announce").textContent = `${run.title}: ${statusText[run.status]}`;
    if (old && !old.planEndedAt && run.planEndedAt) finishedWork = true;
  }
  if (finishedWork) refreshUsage();
  draw();
};
events.onerror = () => ($("offline").hidden = false);

async function refreshModels(harness) {
  if (catalogRequests.has(harness)) return;
  catalogRequests.add(harness);
  const previous = catalogs.get(harness);
  let catalog;
  try {
    const response = await fetch(`/api/models/${encodeURIComponent(harness)}`);
    const result = await response.json();
    if (!response.ok) throw new Error(result.problem);
    catalog = { models: result.models };
  } catch {
    catalog = { models: previous?.models ?? [], problem: "Could not refresh models. Check the agent installation and sign-in." };
  } finally {
    catalogRequests.delete(harness);
  }
  catalogs.set(harness, catalog);
  if (JSON.stringify(previous) !== JSON.stringify(catalog) && visibleHarnesses().has(harness)) {
    delete lastDrawn.sheet;
    draw();
  }
}

function visibleHarnesses() {
  return new Set(Array.from(document.querySelectorAll("[data-model-harness]"), (field) => field.dataset.modelHarness));
}

async function refreshUsage() {
  const button = $("refresh-usage");
  if (button.disabled || !harnesses.length) return;
  button.disabled = true;
  try {
    await Promise.all(harnesses.map(async ({ id }) => {
      let usage = {};
      try {
        const response = await fetch(`/api/usage/${encodeURIComponent(id)}`);
        if (response.ok) usage = await response.json();
      } catch {
        // Keep the window unavailable when the CLI or server cannot report it.
      }
      $(`usage-${id}`).replaceChildren(
        usageWindow("5 hours", usage.fiveHour),
        usageWindow("7 days", usage.sevenDay),
      );
    }));
  } finally {
    button.disabled = false;
  }
}

function usageWindow(label, window) {
  if (!window) return el("p", {}, `${label} · Unavailable`);
  const reset = window.resetsAt && new Date(window.resetsAt);
  return el("div", { className: "usage-window" },
    el("p", { className: "usage-reading" },
      el("span", {}, label),
      el("strong", {}, window.usedPercent >= 100 ? "Limit reached" : `${window.usedPercent}% used`)),
    el("meter", { min: 0, max: 100, value: window.usedPercent, "aria-label": `${label} usage` }),
    reset && el("small", {}, "Resets ", el("time", { dateTime: reset.toISOString() },
      reset.toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }))),
  );
}

// ---- Drawing

/** Redraws one part of the page only if what it shows has changed, and keeps the focus where it was. */
function redraw(id, shows, build) {
  const key = JSON.stringify(shows);
  if (lastDrawn[id] === key) return;
  lastDrawn[id] = key;
  const focused = document.activeElement?.id;
  $(id).replaceChildren(...build());
  if (focused) $(focused)?.focus();
}

function draw() {
  if (!runs) return;
  const run = chosen();
  const waiting = runs.filter(({ status }) => status === "waiting" || status === "refinement").length;
  document.title = waiting ? `${waiting} waiting for you - Factory` : "Factory";
  redraw("runs", [run?.id, runs.map(({ id, title, status }) => [id, title, status])], drawList);
  redraw("sheet", run ?? "new", () => (run ? drawRun(run) : drawNewRun()));
  tick();
}

function drawList() {
  return runs.map((run) =>
    el(
      "a",
      { id: `link-${run.id}`, href: `#${run.id}`, ...(run === chosen() && { "aria-current": "page" }) },
      el("span", { className: `lamp ${run.status}` }),
      el("strong", {}, run.title),
      el("small", {}, statusText[run.status]),
    ),
  );
}

function drawNewRun() {
  const draft = (drafts.new ??= { repo: runs[0]?.repo ?? "", title: "", ticket: "", agent: defaultAgent(), planAgent: defaultAgent() });
  const showChoice = (show) => {
    intakeReady = show;
    lastDrawn.sheet = null;
    draw();
  };
  const submit = doing(async (event) => {
    if (!intakeReady) {
      showChoice(true);
      $("refinement-choice")?.focus();
      return;
    }
    const { id } = await post("/api/runs", { ...draft, refine: event.submitter?.value === "direct" ? "direct" : "interview" });
    drafts.new = { repo: draft.repo, title: "", ticket: "", agent: defaultAgent(), planAgent: defaultAgent() };
    intakeReady = false;
    location.hash = id;
  });
  if (intakeReady) {
    return [
      el("h2", { id: "refinement-choice", tabIndex: -1 }, "Refine and plan"),
      el("p", { className: "where" }, draft.title),
      el(
        "form",
        { onsubmit: submit },
        el("p", {}, "Would you like to answer questions before reviewing the ticket draft?"),
        agentFields("ticket", "Ticket", draft.agent),
        el("button", { className: "button", value: "interview" }, "Ask me questions"),
        el("button", { className: "button quiet", value: "direct" }, "Draft the ticket"),
        el("button", { className: "button quiet", type: "button", onclick: () => showChoice(false) }, "Back to idea"),
      ),
    ];
  }
  return [
    el("h2", {}, "What needs doing?"),
    el(
      "form",
      { onsubmit: submit },
      el(
        "div",
        { className: "field" },
        el("label", { htmlFor: "repo" }, "Repo"),
        el("input", { id: "repo", list: "repos", value: draft.repo, placeholder: "~/repos/my-app", autocomplete: "off", spellcheck: false, required: true, oninput: (e) => (draft.repo = e.target.value) }),
        el("datalist", { id: "repos" }, repos.map((value) => el("option", { value }))),
        el("p", { className: "hint" }, "A Git repo on this machine. Planning only reads it."),
      ),
      ticketFields(draft, (field, value) => (draft[field] = value)),
      agentFields("ticket", "Ticket", draft.agent),
      agentFields("plan", "Planning", draft.planAgent),
      el("button", { className: "button" }, "Refine and plan"),
    ),
  ];
}

function drawRun(run) {
  return [
    el("h2", {}, run.title),
    el("p", { className: "where" }, run.repo),
    ...(run.status === "refining" || run.status === "refinement"
      ? [run.status === "refining" ? drawPlanning(run) : drawRefinement(run)]
      : [drawStations(run), run.status === "planning" ? drawPlanning(run) : run.plan ? drawPlan(run) : drawFailed(run)]),
  ];
}

function drawRefinement(run) {
  const { questions, revision, draft } = run.refinement;
  const ticketAgent = agentFor(run, "ticket");
  const planAgent = agentFor(run, "plan");
  let edits = refinementEdits[run.id];
  if (!edits || edits.revision !== revision) {
    edits = { revision, title: run.title, ticket: draft, answers: questions.map(() => "") };
    refinementEdits[run.id] = edits;
  }
  const submitAnswers = doing(async () => {
    await post(`/api/runs/${run.id}/answer`, { answers: edits.answers, revision, agent: ticketAgent });
  });
  const submitTicket = doing((event) => {
    const action = event.submitter?.value === "refine" ? "reopenRefinement" : "finishRefinement";
    return post(`/api/runs/${run.id}/${action}`, {
      title: edits.title, ticket: edits.ticket, agent: action === "reopenRefinement" ? ticketAgent : planAgent,
    });
  });
  return el(
    "section",
    {},
    drawTicketHistory(run, edits),
    agentFields("ticket", "Ticket", ticketAgent),
    run.problem && el("p", { className: "problem", role: "alert" }, run.problem),
    run.problem && el("button", {
      className: "button quiet",
      onclick: doing(() => post(`/api/runs/${run.id}/retryRefinement`, { agent: ticketAgent })),
    }, "Retry refinement"),
    questions.length > 0 && el(
      "form",
      { onsubmit: submitAnswers },
      el("h3", {}, "Questions"),
      questions.map(({ question, suggestion }, index) => {
        const id = `answer-${index}`;
        const answer = el("textarea", {
          id, rows: 2, required: true, value: edits.answers[index] ?? "",
          oninput: (e) => (edits.answers[index] = e.target.value),
        });
        return el(
          "div",
          { className: "field" },
          el("label", { htmlFor: id }, question),
          el("p", { className: "hint" }, suggestion),
          el("button", {
            type: "button", className: "button quiet",
            onclick: () => { answer.value = edits.answers[index] = suggestion; },
          }, "Use suggested answer"),
          answer,
        );
      }),
      el("button", { className: "button" }, "Send answers"),
    ),
    el(
      "form",
      { onsubmit: submitTicket },
      el("h3", {}, "Ticket draft"),
      ticketFields(edits, (field, value) => (edits[field] = value)),
      agentFields("plan", "Planning", planAgent),
      el("button", { className: "button", value: "plan" }, "Write the plan"),
      el("button", { className: "button quiet", value: "refine" }, "Refine again"),
    ),
  );
}

function drawStations(run) {
  const plan = {
    planning: ["busy", "", run.notes.length ? "Making your changes" : "Reading the code"],
    failed: ["fault", "!", "Stopped"],
  }[run.status] ?? ["done", "✓", clock(run.planEndedAt)];
  const approval = {
    waiting: ["yours", "?", "Waiting for you"],
    approved: ["done", "✓", clock(run.approvedAt)],
  }[run.status] ?? ["", "", "Not yet"];
  const station = (name, [state, mark, detail]) =>
    el("li", { className: state }, el("span", { className: "stop", ariaHidden: "true" }, mark), el("b", {}, name), el("small", {}, detail));
  return el(
    "ol",
    { className: "stations" },
    station("Ticket", ["done", "✓", clock(run.startedAt)]),
    station("Plan", plan),
    station("Your approval", approval),
  );
}

function drawPlanning(run) {
  return el(
    "div",
    { className: "work" },
    el(
      "ul",
      { className: "activity" },
      run.activity.length ? run.activity.map((text) => el("li", {}, text)) : el("li", {}, "Getting started"),
    ),
    el(
      "div",
      { className: "desk" },
      el("dl", { className: "facts" }, fact("Time so far", el("span", { "data-since": run.planStartedAt }))),
      el("button", { id: "stop", className: "button quiet", onclick: doing(() => post(`/api/runs/${run.id}/stop`)) }, "Stop"),
      drawTicket(run),
    ),
  );
}

function drawFailed(run) {
  const agent = agentFor(run, "plan");
  return el(
    "div",
    { className: "work" },
    el("p", { className: "problem" }, run.problem),
    el(
      "div",
      { className: "desk" },
      agentFields("plan", "Planning", agent),
      el("button", { id: "retry", className: "button", onclick: doing(() => post(`/api/runs/${run.id}/retry`, { agent })) }, "Try again"),
      drawTicket(run),
      drawTicketHistory(run),
    ),
  );
}

function drawPlan(run) {
  const copy = el("button", {
    id: "copy",
    className: "button quiet",
    onclick: doing(async () => {
      await navigator.clipboard.writeText(run.plan);
      copy.textContent = "Copied";
    }),
  }, "Copy plan");
  return el(
    "div",
    { className: "work" },
    el("article", { className: "plan" }, markdown(run.plan)),
    el(
      "div",
      { className: "desk" },
      run.status === "approved" ? drawStamp(run) : drawDecision(run),
      copy,
      drawPlanEditor(run),
      el(
        "dl",
        { className: "facts" },
        fact("Took", span(new Date(run.planEndedAt) - new Date(run.planStartedAt))),
        fact("Cost", run.costUsd === null ? "Not measured" : `$${run.costUsd.toFixed(2)}`),
      ),
      drawTicket(run),
      drawTicketHistory(run),
      run.notes.length > 0 &&
        el("details", {}, el("summary", {}, "Changes you asked for"), run.notes.map((note) => el("pre", {}, note))),
    ),
  );
}

function drawPlanEditor(run) {
  const id = `edit-plan-${run.id}`;
  const submit = doing(async (event) => {
    const plan = event.currentTarget.elements.plan.value;
    await post(`/api/runs/${run.id}/editPlan`, { plan });
    delete planEdits[run.id];
    const editor = $(id);
    if (editor) editor.open = false;
  });
  return el(
    "details",
    { id, open: Object.hasOwn(planEdits, run.id) },
    el("summary", {}, "Edit plan"),
    el(
      "form",
      { onsubmit: submit },
      el("label", { htmlFor: "plan-markdown" }, "Plan Markdown"),
      el("textarea", {
        id: "plan-markdown",
        name: "plan",
        rows: 16,
        required: true,
        value: planEdits[run.id] ?? run.plan,
        oninput: (e) => (planEdits[run.id] = e.target.value),
      }),
      el("button", { className: "button quiet" }, "Save plan"),
    ),
  );
}

function drawDecision(run) {
  const agent = agentFor(run, "plan");
  // After a failed change, the request is put back so that it can be sent again.
  const draft = (drafts[run.id] ??= { note: run.problem ? (run.notes.at(-1) ?? "") : "" });
  const send = el("button", {
    id: "change",
    className: "button quiet",
    disabled: !draft.note.trim(),
    onclick: doing(async () => {
      await post(`/api/runs/${run.id}/change`, { ...draft, agent });
      delete drafts[run.id];
    }),
  }, "Ask for changes");
  const approve = doing(async () => {
    justApproved = run.id;
    await post(`/api/runs/${run.id}/approve`);
  });
  const typed = (event) => {
    draft.note = event.target.value;
    send.disabled = !draft.note.trim();
  };
  return el(
    "section",
    { className: "decision" },
    run.problem && el("p", { className: "problem" }, `Your last change didn't finish, so this is the plan from before it. ${run.problem}`),
    el("button", { id: "approve", className: "button", onclick: approve }, "Approve plan"),
    el(
      "div",
      { className: "field" },
      el("label", { htmlFor: "note" }, "Or say what to change"),
      el("textarea", { id: "note", rows: 5, value: draft.note, oninput: typed }),
      el("p", { className: "hint" }, "Answer its questions here too."),
    ),
    agentFields("plan", "Planning", agent),
    send,
  );
}

function drawStamp(run) {
  const fresh = justApproved === run.id;
  justApproved = null;
  const day = new Date(run.approvedAt).toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" });
  return el("p", { className: `stamp${fresh ? " fresh" : ""}` }, "Approved", el("small", {}, day));
}

function agentFields(id, phase, agent) {
  return el(
    "div",
    { className: "agent-fields" },
    el("div", { className: "field" },
      el("label", { htmlFor: `${id}-harness` }, `${phase} agent`),
      el("select", { id: `${id}-harness`, onchange: (e) => {
        agent.harness = e.target.value;
        agent.model = "";
        delete lastDrawn.sheet;
        draw();
        refreshModels(agent.harness);
      } },
        harnesses.map(({ id, label }) => el("option", { value: id, selected: agent.harness === id }, label))),
    ),
    modelField(id, `${phase} model`, agent),
  );
}

function modelField(id, label, agent) {
  const harness = harnesses.find(({ id }) => id === agent.harness);
  const catalog = catalogs.get(agent.harness);
  const models = [
    ["", agent.harness === "claude" ? `Claude default (${claudeDefault})` : `${harness?.label ?? agent.harness} default`],
    ...(catalog?.models ?? []).map(({ model, displayName }) => [model, displayName]),
  ];
  const aliases = { opus: "Opus", sonnet: "Sonnet", haiku: "Haiku" };
  if (agent.model && !models.some(([value]) => value === agent.model))
    models.push([agent.model, agent.harness === "claude" && Object.hasOwn(aliases, agent.model) ? `${aliases[agent.model]} (auto)` : agent.model]);
  return el(
    "div",
    { className: "field", "data-model-harness": agent.harness },
    el("label", { htmlFor: `${id}-model` }, label),
    el("div", { className: "model-select" },
      harness?.icon && el("img", { src: harness.icon, alt: "", width: 16, height: 16 }),
      el("select", { id: `${id}-model`, onchange: (e) => (agent.model = e.target.value) },
        models.map(([value, name]) => el("option", { value, selected: value === agent.model }, name)))),
    catalog?.problem && el("p", { className: "hint", role: "status" }, catalog.problem),
  );
}

function drawTicketHistory(run, draft) {
  const history = run.ticketHistory ?? [];
  if (!history.length) return null;
  return el(
    "details",
    {},
    el("summary", {}, "Ticket history"),
    history.map(({ title, ticket, savedAt }, index) => el(
      "details",
      {},
      el("summary", {}, `Version ${index + 1} · ${title} · ${new Date(savedAt).toLocaleString()}`),
      el("pre", {}, ticket),
      el("button", {
        className: "button quiet",
        onclick: doing(() => post(`/api/runs/${run.id}/restoreTicket`, { title: draft?.title, ticket: draft?.ticket, version: index })),
      }, "Restore as draft"),
    )).reverse(),
  );
}

function ticketFields(values, change) {
  return [
    el(
      "div",
      { className: "field" },
      el("label", { htmlFor: "title" }, "Title"),
      el("input", { id: "title", value: values.title, required: true, oninput: (e) => change("title", e.target.value) }),
    ),
    el(
      "div",
      { className: "field" },
      el("label", { htmlFor: "ticket" }, "Ticket"),
      el("textarea", { id: "ticket", rows: 10, value: values.ticket, required: true, oninput: (e) => change("ticket", e.target.value) }),
    ),
  ];
}

function drawTicket(run) {
  if (run.status === "planning" || run.status === "refining") {
    return el("details", {}, el("summary", {}, "Ticket"), el("pre", {}, run.ticket));
  }
  const draft = ticketEdits[run.id] ?? { title: run.title, ticket: run.ticket };
  const agent = agentFor(run, "ticket");
  const id = `edit-${run.id}`;
  const submit = doing(async (event) => {
    const action = event.submitter?.value === "refine" ? "reopenRefinement" : "edit";
    await post(`/api/runs/${run.id}/${action}`, { ...draft, agent });
    delete ticketEdits[run.id];
    if (draft.ticket.trim() !== run.ticket) delete drafts[run.id];
    const editor = $(id);
    if (editor) editor.open = false;
  });
  return el(
    "details",
    { id, open: Boolean(ticketEdits[run.id]) },
    el("summary", {}, "Edit ticket"),
    el(
      "form",
      { onsubmit: submit },
      ticketFields(draft, (field, value) => {
        draft[field] = value;
        ticketEdits[run.id] = draft;
      }),
      agentFields("ticket", "Ticket", agent),
      el("p", { className: "hint" }, "Changing the ticket opens a new draft for review before planning."),
      el("button", { className: "button quiet" }, "Save ticket"),
      el("button", { className: "button quiet", value: "refine" }, "Refine ticket again"),
    ),
  );
}
const fact = (name, value) => [el("dt", {}, name), el("dd", {}, value)];

// ---- Time

const clock = (time) => new Date(time).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

function span(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function tick() {
  for (const node of document.querySelectorAll("[data-since]"))
    node.textContent = span(Date.now() - new Date(node.dataset.since));
}

// ---- Markdown: headings, paragraphs, lists, code and bold, which is all the prompt asks for

function markdown(text) {
  const blocks = [];
  const lists = []; // Open lists, outermost first: { indent, node }
  let paragraph = null;
  const lines = text.replaceAll("\r", "").split("\n");

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const indent = line.match(/^\s*/)[0].length;
    const fence = line.match(/^\s*(`{3,})/);
    const heading = line.match(/^(#{1,6})\s+(.*)/);
    const item = line.match(/^\s*([-*+]|\d+[.)])\s+(.*)/);
    const inside = () => (indent > 0 ? lists.findLast((list) => list.indent < indent)?.node.lastElementChild : null);

    if (fence) {
      const code = [];
      while (++i < lines.length && !lines[i].trim().startsWith(fence[1])) code.push(lines[i].slice(Math.min(indent, lines[i].match(/^\s*/)[0].length)));
      const block = el("pre", { tabIndex: 0 }, el("code", {}, code.join("\n")));
      const parent = inside();
      parent ? parent.append(block) : blocks.push(block);
      paragraph = null;
    } else if (!line.trim()) {
      paragraph = null;
    } else if (heading) {
      blocks.push(el(heading[1].length <= 2 ? "h3" : "h4", {}, inline(heading[2])));
      lists.length = 0;
      paragraph = null;
    } else if (item) {
      while (lists.length && lists.at(-1).indent > indent) lists.pop();
      const tag = /\d/.test(item[1]) ? "ol" : "ul";
      if (lists.at(-1)?.indent !== indent || lists.at(-1).node.localName !== tag) {
        if (lists.at(-1)?.indent === indent) lists.pop();
        const node = el(tag, tag === "ol" ? { start: parseInt(item[1], 10) } : {});
        const parent = lists.at(-1)?.node.lastElementChild;
        parent ? parent.append(node) : blocks.push(node);
        lists.push({ indent, node });
      }
      const box = item[2].match(/^\[([ xX])\]\s+(.*)/);
      paragraph = el("li", box ? { className: `check${box[1] === " " ? "" : " ticked"}` } : {}, inline(box ? box[2] : item[2]));
      lists.at(-1).node.append(paragraph);
    } else if (paragraph) {
      paragraph.append(" ", ...inline(line.trim()));
    } else {
      const parent = inside();
      if (!parent) lists.length = 0;
      paragraph = el("p", {}, inline(line.trim()));
      parent ? parent.append(paragraph) : blocks.push(paragraph);
    }
  }
  return blocks;
}

function inline(text) {
  return text.split(/(`[^`]+`|\*\*.+?\*\*)/).map((part) => {
    if (/^`[^`]+`$/.test(part)) return el("code", {}, part.slice(1, -1));
    if (/^\*\*.+\*\*$/.test(part)) return el("strong", {}, inline(part.slice(2, -2)));
    return part;
  });
}

// ---- Start

addEventListener("hashchange", () => {
  draw();
  scrollTo(0, 0);
});
setInterval(tick, 1000);
window.addEventListener("focus", () => {
  for (const harness of visibleHarnesses()) refreshModels(harness);
  refreshUsage();
});
$("refresh-usage").onclick = refreshUsage;
const [suggestions, configuration] = await Promise.all([
  fetch("/api/repos").then((response) => response.json(), () => []),
  fetch("/api/model").then((response) => response.ok ? response.json() : {}).catch(() => ({})),
]);
repos = suggestions;
harnesses = configuration.harnesses ?? [];
$("usage").replaceChildren(...harnesses.map(({ id, label }) =>
  el("details", {}, el("summary", {}, label),
    el("div", { id: `usage-${id}`, "aria-live": "polite" }, el("p", {}, "Loading usage…"))),
));
for (const { id } of harnesses) refreshModels(id);
refreshUsage();
if (configuration.model) {
  const model = configuration.model;
  const [, family, major, minor] = model.match(/^(?:claude-)?(opus|sonnet|haiku)(?:-(\d+)(?:-(\d+))?)?$/i) ?? [];
  claudeDefault = family
    ? `${family[0].toUpperCase()}${family.slice(1)}${major ? ` ${major}${minor ? `.${minor}` : ""}` : ""}`
    : model;
}
delete lastDrawn.sheet;
draw();
