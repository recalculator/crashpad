/**
 * The setup wizard's static page, script and styles. Served with a CSP that allows only
 * same-origin scripts and styles; the script builds the DOM with textContent (no HTML
 * from data), keeps nothing in browser storage, and reloads its state from the server
 * whenever the tab regains focus, so returning from GitHub or Claude resumes in place.
 */

export const WIZARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Set up Crashpad</title>
<link rel="stylesheet" href="/setup/app.css">
<script src="/setup/app.js" defer></script>
</head>
<body>
<header class="top">
  <div class="brand"><span class="mark" aria-hidden="true"></span>Crashpad</div>
  <div id="who" class="who"></div>
</header>
<main>
  <h1>Check pull requests without your laptop running</h1>
  <p class="lede">Crashpad runs its checks on your repository's GitHub Actions. When a check fails, you can ask your own Claude cloud task to propose a fix. Crashpad verifies the fix itself before it opens a draft pull request.</p>
  <section id="ready" aria-live="polite"></section>
  <ol id="steps" class="steps"></ol>
  <p id="error" class="error" role="alert" hidden></p>
</main>
</body>
</html>
`;

export const WIZARD_CSS = `:root{
  --bg:#eef1f4; --panel:#ffffff; --ink:#18212d; --muted:#5b6675; --line:#d5dbe2;
  --pad:#2c5fd8; --ok:#1d7f49; --wait:#9a6510; --bad:#b4372a; --code:#f3f5f8;
  color-scheme: light dark;
}
@media (prefers-color-scheme: dark){:root{
  --bg:#12171e; --panel:#1a212b; --ink:#e6ebf1; --muted:#9aa6b4; --line:#2c3644;
  --pad:#7ea2ff; --ok:#4cc483; --wait:#e0a948; --bad:#f07a6a; --code:#202935;
}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
.top{display:flex;justify-content:space-between;align-items:center;padding:14px 24px;border-bottom:1px solid var(--line)}
.brand{font-weight:700;letter-spacing:-.01em;display:flex;align-items:center;gap:10px}
.mark{width:18px;height:12px;border-radius:3px 3px 8px 8px;background:var(--pad);display:inline-block}
.who{color:var(--muted);font-size:14px;display:flex;gap:12px;align-items:center}
main{max-width:760px;margin:0 auto;padding:40px 24px 80px}
h1{font-size:2rem;line-height:1.15;letter-spacing:-.02em;margin:0 0 12px;max-width:22ch}
.lede{color:var(--muted);max-width:62ch;margin:0 0 32px}
h2{font-size:1.15rem;margin:0}
h3{font-size:1rem;margin:16px 0 6px}
p{margin:8px 0;max-width:68ch}
a{color:var(--pad)}
code,kbd{font:13px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--code);padding:1px 5px;border-radius:4px}
.steps{list-style:none;padding:0;margin:0;counter-reset:step}
.step{position:relative;padding:0 0 28px 48px;counter-increment:step}
.step::before{content:counter(step);position:absolute;left:0;top:0;width:30px;height:30px;border-radius:50%;display:grid;place-items:center;font-weight:700;font-size:14px;border:2px solid var(--line);background:var(--panel);color:var(--muted)}
.step::after{content:"";position:absolute;left:15px;top:34px;bottom:4px;width:2px;background:var(--line)}
.step:last-child::after{display:none}
.step.done::before{content:"✓";border-color:var(--ok);color:var(--ok)}
.step.current::before{border-color:var(--pad);color:var(--pad)}
.step.blocked::before{content:"!";border-color:var(--bad);color:var(--bad)}
.step .head{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 12px;min-height:30px}
.step .sum{overflow-wrap:anywhere}
.step .sum{color:var(--muted);font-size:14px}
.body{margin-top:10px;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:18px 20px}
.step.done .body,.step.later .body{display:none}
.step.done.open .body{display:block}
.row{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-top:12px}
button,.btn{font:inherit;font-size:15px;font-weight:600;border-radius:8px;padding:8px 14px;border:1px solid var(--pad);background:var(--pad);color:#fff;cursor:pointer;text-decoration:none;display:inline-block}
button.quiet,.btn.quiet{background:transparent;color:var(--pad)}
button.danger{background:transparent;border-color:var(--bad);color:var(--bad)}
button:disabled{opacity:.5;cursor:default}
button:focus-visible,.btn:focus-visible,input:focus-visible,summary:focus-visible,textarea:focus-visible{outline:3px solid var(--pad);outline-offset:2px}
.link{background:none;border:none;color:var(--pad);padding:0;font-weight:500;text-decoration:underline;cursor:pointer}
label{display:block;font-weight:600;font-size:14px;margin:14px 0 4px}
input[type=text],input[type=password],input[type=number]{width:100%;font:inherit;padding:8px 10px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--ink)}
.hint{color:var(--muted);font-size:14px}
.repo{border-top:1px solid var(--line);padding:12px 0}
.repo:first-child{border-top:none;padding-top:0}
.repo .name{font-weight:600}
.chk{display:flex;gap:10px;align-items:flex-start;font-weight:400;margin:0}
.areas{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0}
.tag{font-size:13px;padding:2px 8px;border-radius:999px;border:1px solid var(--line);color:var(--muted)}
.tag.on{border-color:var(--ok);color:var(--ok)}
ul.plain{margin:6px 0;padding-left:20px}
ul.plain li{margin:3px 0}
.instr{white-space:pre-wrap;max-height:180px;overflow:auto;background:var(--code);border-radius:8px;padding:10px 12px;font:13px/1.45 ui-monospace,Menlo,monospace;border:1px solid var(--line)}
.choice{border:2px solid var(--pad);border-radius:10px;padding:14px 16px;display:block;font-weight:400}
.note{border-left:3px solid var(--wait);padding:4px 0 4px 12px;margin:12px 0;color:var(--ink)}
.note.bad{border-color:var(--bad)}
.note.ok{border-color:var(--ok)}
.error{color:var(--bad);font-weight:600}
#ready{margin:0 0 32px}
.lights{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:16px 20px}
.lights .repo-line{display:grid;grid-template-columns:minmax(140px,1fr) repeat(3,auto);gap:8px 18px;align-items:center;padding:8px 0;border-top:1px solid var(--line)}
.lights .repo-line:first-of-type{border-top:none}
.light{display:flex;align-items:center;gap:6px;font-size:14px;color:var(--muted)}
.light i{width:10px;height:10px;border-radius:50%;background:var(--line);display:inline-block}
.light.ok i{background:var(--ok)} .light.wait i{background:var(--wait)} .light.bad i{background:var(--bad)}
.verdict{font-size:1.25rem;font-weight:700;margin:0 0 4px}
.verdict.ok{color:var(--ok)}
.next{grid-column:1/-1;font-size:14px;color:var(--ink);margin:0}
details{margin-top:14px}
summary{cursor:pointer;color:var(--muted);font-weight:600}
@media (max-width:640px){.lights .repo-line{grid-template-columns:1fr}.step{padding-left:40px}h1{font-size:1.6rem}}
@media (prefers-reduced-motion:no-preference){.body{animation:in .18s ease-out}@keyframes in{from{opacity:0;transform:translateY(-3px)}}}
`;

export const WIZARD_JS = `"use strict";
let S = null, busy = false, poll = null, openDone = {};
const $ = (id) => document.getElementById(id);
function h(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k === "class") e.className = v; else if (k.startsWith("on")) e.addEventListener(k.slice(2), v); else if (k === "text") e.textContent = v; else e.setAttribute(k, v === true ? "" : v);
  }
  for (const c of kids.flat(Infinity)) if (c != null && c !== false) e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return e;
}
async function api(method, path, body) {
  const r = await fetch(path, { method, headers: { "content-type": "application/json", "x-crashpad-csrf": S ? S.csrf : "" }, body: body === undefined ? undefined : JSON.stringify(body), credentials: "same-origin" });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || ("Request failed (" + r.status + ")"));
  return j;
}
function showError(e) { const el = $("error"); el.hidden = !e; el.textContent = e ? e.message || String(e) : ""; }
async function act(fn) {
  if (busy) return; busy = true; showError(null);
  document.querySelectorAll("button").forEach((b) => (b.disabled = true));
  try { await fn(); } catch (e) { showError(e); } finally { busy = false; await load(); }
}
async function load() {
  try {
    const r = await fetch("/api/onboarding/state", { credentials: "same-origin" });
    S = await r.json();
    render();
  } catch (e) { showError(e); }
}
window.addEventListener("focus", () => { if (!busy) load(); });
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && !busy) load(); });
document.addEventListener("DOMContentLoaded", load);

function selectedRepos() { return (S.repos || []).filter((r) => r.selected); }
function step(state, title, summary, body, key) {
  const li = h("li", { class: "step " + state + (openDone[key] ? " open" : "") });
  const head = h("div", { class: "head" }, h("h2", { text: title }), summary ? h("span", { class: "sum", text: summary }) : null);
  if (state === "done") head.append(h("button", { class: "link", onclick: () => { openDone[key] = !openDone[key]; render(); } , text: openDone[key] ? "Hide" : "Change" }));
  li.append(head, h("div", { class: "body" }, body));
  return li;
}

// Re-rendering (for example when the tab regains focus after copying something from Claude)
// must not lose what the user typed or which sections they opened. Kept in memory only.
function keepUiState() {
  const values = {}, open = {};
  document.querySelectorAll("input[id]").forEach((i) => { if (i.type !== "checkbox") values[i.id] = i.value; });
  document.querySelectorAll("details").forEach((d) => { const k = d.querySelector("summary")?.textContent + "|" + (d.closest(".repo")?.querySelector(".name")?.textContent || ""); open[k] = d.open; });
  const focus = document.activeElement && document.activeElement.id;
  return () => {
    for (const [id, v] of Object.entries(values)) { const i = document.getElementById(id); if (i && v) i.value = v; }
    document.querySelectorAll("details").forEach((d) => { const k = d.querySelector("summary")?.textContent + "|" + (d.closest(".repo")?.querySelector(".name")?.textContent || ""); if (k in open) d.open = open[k]; });
    if (focus && document.getElementById(focus)) document.getElementById(focus).focus();
  };
}

function render() {
  const restore = keepUiState();
  renderPage();
  restore();
}

function renderPage() {
  const who = $("who"); who.replaceChildren();
  if (S.signedIn) who.append(h("span", { text: "Signed in as " + S.user.login }), h("button", { class: "link", onclick: () => act(async () => { await api("POST", "/api/onboarding/signout", {}); }), text: "Sign out" }));
  renderReady();
  const steps = $("steps"); steps.replaceChildren();
  const signed = S.signedIn, installed = signed && (S.repos || []).length > 0, chosen = installed && selectedRepos().length > 0;
  const subscribed = chosen && S.choice === "subscription", connected = subscribed && !!S.connection;
  const cur = !signed ? 1 : !installed ? 2 : !chosen ? 3 : !subscribed ? 4 : !connected ? 5 : 6;
  const st = (n) => (n < cur ? "done" : n === cur ? "current" : "later");

  steps.append(step(st(1), "Sign in with GitHub", signed ? S.user.login : "", signInBody(), "s1"));
  steps.append(step(st(2), "Install the Crashpad GitHub App", installed ? (S.repos.length + " repositor" + (S.repos.length === 1 ? "y" : "ies") + " available") : "", installBody(), "s2"));
  steps.append(step(st(3), "Choose repositories", chosen ? selectedRepos().map((r) => r.repo).join(", ") : "", reposBody(), "s3"));
  steps.append(step(st(4), "Choose how repairs are proposed", subscribed ? "Your Claude subscription" : "", choiceBody(), "s4"));
  steps.append(step(st(5), "Connect your Claude cloud task", connected ? "Task " + S.connection.triggerId : "", taskBody(), "s5"));
  steps.append(step(cur >= 6 ? "current" : "later", "Set up cloud checks and test", "", cloudBody(), "s6"));
  const waiting = S.connection && S.connection.test && S.connection.test.launched && !S.connection.test.handoffVerifiedAt;
  const prOpen = (S.repos || []).some((r) => r.selected && r.checks.workflow === "setup-pr-open");
  clearTimeout(poll);
  if (waiting || prOpen) poll = setTimeout(() => { if (!busy) load(); }, 10000);
}

function renderReady() {
  const box = $("ready"); box.replaceChildren();
  if (!S.signedIn || !selectedRepos().length) return;
  const repos = selectedRepos();
  const all = repos.every((r) => r.ready);
  const wrap = h("div", { class: "lights" }, h("p", { class: "verdict" + (all ? " ok" : ""), text: all ? "Ready" : "Not ready yet" }),
    h("p", { class: "hint", text: "Each part is verified separately. Crashpad shows Ready only when all three have been confirmed." }));
  for (const r of repos) {
    const c = r.checks;
    const app = h("span", { class: "light ok" }, h("i"), "App installed");
    const exec = c.execution === "verified" ? ["ok", "Cloud checks verified"] : c.workflow === "missing" ? ["", "Cloud checks not set up"] : ["wait", "Cloud checks waiting for a first run"];
    const cl = c.claude === "handoff-verified" ? ["ok", "Claude handoff verified"] : c.claude === "launched" ? ["wait", "Claude task launched"] : c.claude === "connected-untested" ? ["wait", "Claude connected, not tested"] : ["", "Claude not connected"];
    wrap.append(h("div", { class: "repo-line" }, h("strong", { text: r.repo }), app,
      h("span", { class: "light " + exec[0] }, h("i"), exec[1]), h("span", { class: "light " + cl[0] }, h("i"), cl[1]), h("p", { class: "next", text: r.next })));
  }
  box.append(wrap);
}

function signInBody() {
  if (S.signedIn) return h("p", { text: "Signed in as " + S.user.login + "." });
  if (S.signInMethod === "redirect") return [h("p", { text: "Crashpad uses your GitHub sign-in only to see which repositories you have installed the App on." }), h("div", { class: "row" }, h("a", { class: "btn", href: "/auth/github/start", text: "Sign in with GitHub" }))];
  const d = S.device;
  const out = [h("p", { text: "Crashpad uses your GitHub sign-in only to see which repositories you have installed the App on." })];
  if (d) {
    out.push(h("p", {}, "Enter the code ", h("kbd", { text: d.userCode }), " on GitHub, then come back to this tab."), h("div", { class: "row" }, h("a", { class: "btn", href: d.verificationUri, target: "_blank", rel: "noopener", text: "Open GitHub" })));
    devicePoll();
  } else out.push(h("div", { class: "row" }, h("button", { onclick: () => act(async () => { await api("POST", "/api/onboarding/device/start", {}); }), text: "Sign in with GitHub" })));
  return out;
}
let deviceTimer = null;
function devicePoll() {
  clearTimeout(deviceTimer);
  deviceTimer = setTimeout(async () => {
    try { const r = await api("POST", "/api/onboarding/device/poll", {}); if (r.status === "signed-in") return load(); devicePoll(); } catch (e) { showError(e); }
  }, 5000);
}

function installBody() {
  const out = [h("p", { text: "Install the App on your account or organization and choose the repositories Crashpad may check. You can change the selection later on GitHub." })];
  if (S.app && S.app.installUrl) out.push(h("div", { class: "row" }, h("a", { class: "btn", href: S.app.installUrl, target: "_blank", rel: "noopener", text: "Install on GitHub" }), h("button", { class: "quiet", onclick: () => act(async () => {}), text: "I've installed it" })));
  for (const e of S.syncErrors || []) out.push(h("p", { class: "note bad", text: "Repository list may be out of date: " + e + "." }));
  if (S.signedIn && !S.tokenFresh) out.push(h("p", { class: "note" }, "Your GitHub sign-in has expired, so new installations are not visible. ", h("a", { href: "/auth/github/start", text: "Sign in again" })));
  return out;
}

function reposBody() {
  const list = h("div");
  for (const r of S.repos || []) {
    const box = h("input", { type: "checkbox", checked: r.selected, onchange: (e) => act(async () => {
      const sel = new Set(selectedRepos().map((x) => x.repo)); e.target.checked ? sel.add(r.repo) : sel.delete(r.repo);
      await api("POST", "/api/onboarding/select", { repos: [...sel] });
      if (e.target.checked && !r.inspection) await api("POST", "/api/onboarding/inspect", { repo: r.repo });
    }) });
    const item = h("div", { class: "repo" }, h("label", { class: "chk" }, box, h("span", { class: "name", text: r.repo })));
    if (r.selected) item.append(inspection(r));
    list.append(item);
  }
  return [h("p", { text: "Crashpad reads each selected repository's files to find what it can check. Nothing is run here." }), (S.syncErrors || []).map((e) => h("p", { class: "note bad", text: "Repository list may be out of date: " + e + "." })), list];
}

const AREA_NAMES = { database: "Database", api: "API contracts", config: "Startup and configuration", permissions: "Permissions", workflows: "Workflows" };
function inspection(r) {
  const i = r.inspection;
  if (!i) return h("div", { class: "row" }, h("button", { class: "quiet", onclick: () => act(() => api("POST", "/api/onboarding/inspect", { repo: r.repo })), text: "Inspect" }));
  const out = h("div");
  if (!i.supported) { out.append(h("p", { class: "note bad", text: i.blockers.join(" ") })); return out; }
  out.append(h("div", { class: "areas" }, Object.entries(i.areas).map(([a, s]) => h("span", { class: "tag" + (s === "detected" ? " on" : ""), text: AREA_NAMES[a] + (s === "detected" ? "" : ": not found") }))));
  if (i.blockers.length) out.append(h("p", { class: "note bad", text: i.blockers.join(" ") }));
  const det = h("details", {}, h("summary", { text: "What Crashpad found and what it cannot check" }),
    h("h3", { text: "Found" }), h("ul", { class: "plain" }, i.facts.map((f) => h("li", { text: f }))),
    i.missing.length ? [h("h3", { text: "Not checked" }), h("p", { class: "hint", text: "These areas are reported as missing coverage on every check, never as passed." }), h("ul", { class: "plain" }, i.missing.map((m) => h("li", { text: (AREA_NAMES[m.area] || m.area) + ": " + m.message })))] : null);
  out.append(det);
  out.append(h("p", { class: "hint", text: "Cloud runs use only what is in the repository plus what Crashpad discovers. Scenarios or settings saved with Crashpad on a computer are not available to them." }));
  return out;
}

function choiceBody() {
  return [
    h("div", { class: "choice" }, h("strong", { text: "Use my Claude subscription" }),
      h("p", { text: "Repairs run as a Claude Code cloud task in your own Claude account and count toward your plan's usage limits. Crashpad never needs an API key. Ordinary checks don't use Claude." })),
    h("div", { class: "row" }, h("button", { onclick: () => act(() => api("POST", "/api/onboarding/choice", { choice: "subscription" })), text: "Use my Claude subscription" })),
    h("details", {}, h("summary", { text: "Other ways to run Crashpad" }), h("p", { class: "hint", text: "A Crashpad companion on your own computer can also run checks and repairs (crashpad connect). That needs the computer to be on, and isn't covered by this setup." })),
  ];
}

function taskBody() {
  const c = S.connection;
  const copy = h("button", { class: "quiet", onclick: async () => { try { await navigator.clipboard.writeText(S.taskInstruction); copy.textContent = "Copied"; } catch { showError(new Error("Copy failed; select the text and copy it.")); } }, text: "Copy instructions" });
  const guide = [
    h("p", { text: "You create the task in Claude yourself. Anthropic has no API for creating tasks, so Crashpad can't do this step for you." }),
    h("p", { class: "hint", text: "This page keeps what you type while you switch tabs, so you can copy values back and forth." }),
    h("ol", { class: "plain" },
      h("li", {}, "Click ", copy, "."),
      h("li", {}, h("a", { href: S.routinesPage, target: "_blank", rel: "noopener", text: "Open Claude's tasks page" }), " (claude.ai/code/routines) and click New task (on some accounts, New routine)."),
      h("li", { text: "Name it, for example “Crashpad repairs”. In the prompt box, paste the instructions you copied." }),
      h("li", { text: "Repositories: add " + (selectedRepos().map((r) => r.repo).join(", ") || "your selected repositories") + ". If a repository is missing from Claude's list, give Claude's GitHub app access to it first." }),
      h("li", { text: "Environment: keep the default (Limited network, with package managers allowed). Don't change the branch setting: Claude pushes only claude/ branches." }),
      h("li", { text: "Connectors: remove every connector from this task. It doesn't need them." }),
      h("li", { text: "Skip the schedule and save the task." }),
      h("li", { text: "Open the task again and click Edit. Under Triggers, click Add another trigger (or +), choose API, then click Generate token." }),
      h("li", { text: "Copy the trigger URL (https://api.anthropic.com/…/fire) into Trigger URL below. Then copy the token (sk-ant-oat01-…) into Trigger token. Claude shows the token only once; if you lose it, click Regenerate on the trigger." }),
      h("li", { text: "Click Connect task, then Test connection in the next step." })),
    h("div", { class: "instr", text: S.taskInstruction }),
  ];
  const form = h("form", { onsubmit: (e) => { e.preventDefault(); const f = new FormData(e.target); act(async () => { await api("POST", "/api/onboarding/connection", { triggerUrl: f.get("url"), token: f.get("token") }); e.target.reset(); }); } },
    h("label", { for: "url", text: "Trigger URL" }), h("input", { id: "url", name: "url", type: "text", required: true, autocomplete: "off", spellcheck: "false", placeholder: "https://api.anthropic.com/v1/claude_code/routines/trig_…/fire" }),
    h("label", { for: "token", text: "Trigger token" }), h("input", { id: "token", name: "token", type: "password", required: true, autocomplete: "off", placeholder: "sk-ant-oat01-…" }),
    h("p", { class: "hint", text: "Crashpad encrypts the token and keeps it on its server. It's never shown again or stored in this browser. The token can only start this one task; it can't read your sessions." }),
    h("div", { class: "row" }, h("button", { type: "submit", text: c ? "Replace token" : "Connect task" })));
  if (!c) return [guide, form];
  return [
    h("p", { class: "note ok", text: "Connected to task " + c.triggerId + " since " + new Date(c.createdAt).toLocaleString() + "." }),
    c.lastError ? h("p", { class: "note bad", text: "Last problem: " + c.lastError.message }) : null,
    h("details", {}, h("summary", { text: "Replace the token, show the instructions again, or disconnect" }), guide, form,
      h("div", { class: "row" }, h("button", { class: "danger", onclick: () => { if (confirm("Disconnect this Claude task? Repairs can't be requested until you connect one again.")) act(() => api("DELETE", "/api/onboarding/connection", {})); }, text: "Disconnect" }))),
  ];
}

function cloudBody() {
  const out = [];
  if (S.serviceReady && (!S.serviceReady.publicUrl || !S.serviceReady.commit)) out.push(h("p", { class: "note bad", text: "This Crashpad service doesn't know its public URL or deployed commit, so it can't write the workflow yet. The service operator needs to set CRASHPAD_PUBLIC_URL." }));
  for (const r of selectedRepos()) {
    const box = h("div", { class: "repo" }, h("div", { class: "name", text: r.repo }));
    const c = r.checks;
    if (c.workflow === "missing") {
      box.append(h("p", { text: "Crashpad opens a pull request that adds one workflow file, " }, h("code", { text: ".github/workflows/crashpad.yml" }), ". It runs checks on this repository's GitHub Actions and stores no secrets. Nothing reaches the default branch until you merge it."));
      if (r.workflowsPermission !== "write") box.append(h("p", { class: "note bad", text: "GitHub only lets an App add workflow files with the \\"Workflows: Read and write\\" repository permission. The App owner adds it under the App's Permissions & events settings, and then the installation's owner accepts the new permission on GitHub." }));
      box.append(h("div", { class: "row" }, h("button", { disabled: r.workflowsPermission !== "write" || (r.inspection && !r.inspection.supported), onclick: () => act(() => api("POST", "/api/onboarding/repos/setup", { repo: r.repo })), text: "Open setup pull request" })));
    } else if (c.workflow === "setup-pr-open" && r.setupPr) {
      box.append(h("p", {}, "Setup pull request ", h("a", { href: r.setupPr.url, target: "_blank", rel: "noopener", text: "#" + r.setupPr.number }), " is open. Its own Crashpad check is the first cloud run. Review it and merge it when it's done."));
    } else box.append(h("p", { text: "The workflow is on the default branch." }));
    box.append(h("p", { class: "hint", text: c.execution === "verified" ? "Cloud execution verified: a workflow run reported on " + new Date(r.firstReport.at).toLocaleString() + "." : "Cloud execution isn't verified yet. It will be after the first workflow run reports." }));
    if (S.connection) box.append(testBlock(r));
    box.append(advanced(r));
    if (r.errors.length) box.append(h("p", { class: "note bad", text: r.errors.join(" ") }));
    out.push(box);
  }
  return out;
}

function testBlock(r) {
  const t = S.connection.test;
  const mine = t && t.repo === r.repo;
  const out = h("div");
  if (mine && t.handoffVerifiedAt) out.append(h("p", { class: "note ok", text: t.message }));
  else if (mine && t.launched) out.append(h("p", { class: "note" }, "Task launched", t.sessionUrl ? [" (", h("a", { href: t.sessionUrl, target: "_blank", rel: "noopener", text: "open session" }), ")"] : "", ". Launching a session doesn't prove the handoff works. " + t.message));
  else if (mine) out.append(h("p", { class: "note bad", text: t.message }));
  out.append(h("p", { class: "hint", text: "Testing the connection starts a real session of your task. It uses a small amount of your Claude usage. The task pushes an empty test branch, Crashpad reads that branch from GitHub, and then deletes it." }));
  out.append(h("div", { class: "row" }, h("button", { class: "quiet", onclick: () => act(() => api("POST", "/api/onboarding/connection/test", { repo: r.repo })), text: mine && t.handoffVerifiedAt ? "Test connection again" : "Test connection" })));
  return out;
}

function advanced(r) {
  const p = r.policy;
  const auto = h("input", { type: "checkbox", checked: p.autoRepair });
  const max = h("input", { type: "number", min: "0", max: "10", value: String(p.maxRepairsPerPr) });
  return h("details", {}, h("summary", { text: "Advanced settings" }),
    h("label", { class: "chk" }, auto, h("span", { text: "Start a repair automatically when a check fails. This uses your Claude usage without asking each time. Pull requests from forks are never repaired." })),
    h("label", { text: "Most repairs per pull request" }), max,
    h("div", { class: "row" }, h("button", { class: "quiet", onclick: () => act(() => api("POST", "/api/onboarding/repos/settings", { repo: r.repo, autoRepair: auto.checked, maxRepairsPerPr: Number(max.value) })), text: "Save settings" }),
      r.checks.cloudEnabled ? h("button", { class: "danger", onclick: () => act(() => api("POST", "/api/onboarding/repos/settings", { repo: r.repo, cloudEnabled: false })), text: "Turn off cloud checks" }) : null));
}
`;
