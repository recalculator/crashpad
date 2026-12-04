import { LOGO_INLINE_SVG } from "./brand.ts";

/**
 * The setup page: static HTML, styles and script, served with a CSP that allows only
 * same-origin scripts and styles. The script builds the DOM with textContent (no HTML
 * from data) and reloads its state from the server whenever the tab regains focus, so
 * returning from GitHub or Claude resumes in place. Progress lives on the server. The only
 * thing kept in the browser is an unsaved trigger URL draft (sessionStorage, never the
 * token) and which sections are open.
 */

export const WIZARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Crashpad setup (beta)</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/favicon.ico" sizes="64x64" type="image/png">
<link rel="apple-touch-icon" href="/setup/apple-touch-icon.png">
<link rel="stylesheet" href="/setup/app.css">
<script src="/setup/app.js" defer></script>
</head>
<body>
<a class="skip" href="#main">Skip to setup</a>
<header class="top">
  <a class="brand" href="/setup">${LOGO_INLINE_SVG}<span>Crashpad</span><span class="beta">Beta</span></a>
  <div id="who" class="who"></div>
</header>
<main id="main">
  <section class="hero">
    <h1>Catch regressions. Verify repairs.</h1>
    <p class="lede">Crashpad checks each pull request's database changes: it runs your application's queries against the database before and after the new migrations, with generated data, and reports what breaks. Repairs with your Claude cloud task are optional.</p>
    <ul class="facts">
      <li>Checks run on your repository's GitHub Actions, so your laptop doesn't need to be on. No Claude account is needed for checks.</li>
      <li>Supported in this beta: Node.js and TypeScript projects with PostgreSQL migrations (SQL, Prisma or Drizzle). Prisma model calls are a narrow beta (Prisma 4.7 to 7.x; see what's supported). <a href="/support">What's supported</a></li>
      <li>Crashpad reports what it checked and what it couldn't. It can't promise to catch every bug.</li>
    </ul>
  </section>
  <section id="status" aria-live="polite"></section>
  <p id="error" class="alert" role="alert" hidden></p>
  <ol id="steps" class="steps"></ol>
</main>
<footer class="foot"><span>Crashpad beta.</span> <a href="/support">Support and coverage</a> <a href="https://github.com/recalculator/crashpad/blob/main/docs/cloud.md" target="_blank" rel="noopener">How the cloud setup works</a></footer>
</body>
</html>
`;

export const WIZARD_CSS = `:root{
  --bg:#f4f2ec; --panel:#ffffff; --ink:#282722; --muted:#5f5c54; --line:#d9d5cb; --soft:#ebe8e0;
  --ok:#256b40; --wait:#8a5a08; --bad:#a8321f; --focus:#1f4fd1;
  color-scheme: light dark;
}
@media (prefers-color-scheme: dark){:root{
  --bg:#161613; --panel:#1f1e1a; --ink:#eeebe3; --muted:#aaa69c; --line:#38362f; --soft:#2a2924;
  --ok:#6fcf97; --wait:#e8b65a; --bad:#f08a78; --focus:#8fb0ff;
}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:inherit;text-decoration-thickness:1px;text-underline-offset:2px}
.skip{position:absolute;left:-9999px}.skip:focus{left:12px;top:8px;background:var(--panel);padding:6px 10px;border-radius:6px;z-index:2}
.top{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:14px 24px;border-bottom:1px solid var(--line)}
.brand{display:flex;align-items:center;gap:10px;font-weight:700;font-size:17px;text-decoration:none;letter-spacing:-.01em}
.mark{width:32px;height:32px;display:block}
.beta{font-size:12px;font-weight:600;border:1px solid var(--ink);border-radius:999px;padding:1px 8px;letter-spacing:.02em}
.who{color:var(--muted);font-size:14px;display:flex;gap:12px;align-items:center;flex-wrap:wrap;justify-content:flex-end}
main{max-width:780px;margin:0 auto;padding:44px 24px 40px}
.hero h1{font-size:clamp(1.9rem,4.6vw,2.6rem);line-height:1.08;letter-spacing:-.025em;margin:0 0 14px;font-weight:750}
.lede{font-size:1.08rem;max-width:60ch;margin:0 0 16px}
.facts{margin:0 0 32px;padding:0;list-style:none;color:var(--muted);font-size:15px;max-width:66ch}
.facts li{padding-left:16px;position:relative;margin:4px 0}.facts li::before{content:"";position:absolute;left:0;top:.7em;width:6px;height:2px;background:var(--muted)}
h2{font-size:1.12rem;margin:0;line-height:1.3}
h3{font-size:.95rem;margin:16px 0 6px}
p{margin:8px 0;max-width:68ch}
code,kbd{font:13px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--soft);padding:1px 5px;border-radius:4px}
.steps{list-style:none;padding:0;margin:0}
.step{position:relative;padding:0 0 26px 50px}
.step .num{position:absolute;left:0;top:0;width:32px;height:32px;border-radius:50%;display:grid;place-items:center;font-weight:700;font-size:14px;border:2px solid var(--line);background:var(--panel);color:var(--muted)}
.step::after{content:"";position:absolute;left:15px;top:36px;bottom:4px;width:2px;background:var(--line)}
.step:last-child::after{display:none}
.step.done .num{border-color:var(--ok);color:var(--ok)}
.step.current .num{border-color:var(--ink);color:var(--panel);background:var(--ink)}
.step.blocked .num{border-color:var(--bad);color:var(--bad)}
.step .head{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 12px;min-height:32px}
.step .sum{color:var(--muted);font-size:14px;overflow-wrap:anywhere}
.step .tag{font-size:12px;font-weight:600;color:var(--muted)}
.body{margin-top:10px;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:18px 20px}
.step.done .body,.step.later .body{display:none}
.step.done.open .body,.step.later.open .body{display:block}
.why{margin-top:0}
.row{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-top:14px}
button,.btn{font:inherit;font-size:15px;font-weight:600;border-radius:8px;padding:9px 16px;border:1.5px solid var(--ink);background:var(--ink);color:var(--panel);cursor:pointer;text-decoration:none;display:inline-block;line-height:1.3}
button.quiet,.btn.quiet{background:transparent;color:var(--ink)}
button.inline{font-size:13px;padding:2px 10px;border-width:1px;vertical-align:baseline}
button.danger{background:transparent;border-color:var(--bad);color:var(--bad)}
button:disabled{opacity:.45;cursor:not-allowed}
.link{background:none;border:none;color:inherit;padding:0;font-weight:500;font-size:14px;text-decoration:underline;cursor:pointer}
:focus-visible{outline:3px solid var(--focus);outline-offset:2px;border-radius:4px}
label{display:block;font-weight:600;font-size:14px;margin:14px 0 4px}
input[type=text],input[type=password],input[type=number]{width:100%;font:inherit;padding:9px 11px;border-radius:8px;border:1.5px solid var(--line);background:var(--bg);color:var(--ink)}
input:focus-visible{border-color:var(--focus)}
.hint{color:var(--muted);font-size:14px}
.repo{border-top:1px solid var(--line);padding:14px 0}
.repo:first-child{border-top:none;padding-top:0}
.repo .name{font-weight:650}
.chk{display:flex;gap:10px;align-items:flex-start;font-weight:400;margin:0}
.chk input{margin-top:5px;width:16px;height:16px}
.areas{display:flex;flex-wrap:wrap;gap:6px;margin:10px 0}
.area{font-size:13px;padding:2px 9px;border-radius:999px;border:1px solid var(--line);color:var(--muted)}
.area.on{border-color:var(--ok);color:var(--ok)}
ol.plain,ul.plain{margin:6px 0;padding-left:22px}
ol.plain li,ul.plain li{margin:5px 0}
.instr{white-space:pre-wrap;max-height:190px;overflow:auto;background:var(--soft);border-radius:8px;padding:10px 12px;font:13px/1.45 ui-monospace,Menlo,monospace;border:1px solid var(--line)}
.outcome{display:grid;gap:4px;margin-top:14px;font-size:14px}
.outcome p{margin:0}
.outcome b{font-weight:650}
.note{border-left:3px solid var(--wait);padding:4px 0 4px 12px;margin:12px 0}
.note.bad{border-color:var(--bad)}
.doc{max-width:760px}.doc h2{font-size:19px;margin:30px 0 8px}.doc code{font:13px ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--soft);padding:1px 4px;border-radius:4px}.doc li{margin:6px 0}
.divider{list-style:none;margin:30px 0 6px;padding-top:14px;border-top:1px solid var(--line);color:var(--muted);font-size:14px;font-weight:600}
pre.code{overflow:auto;max-height:320px;background:var(--soft);padding:10px 12px;border-radius:8px;font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre}
.note.ok{border-color:var(--ok)}
.alert{border:1.5px solid var(--bad);border-radius:8px;padding:10px 14px;margin:0 0 20px;color:var(--ink);background:var(--panel)}
.alert strong{color:var(--bad)}
#status{margin:0 0 30px}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:16px 20px}
.overall{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap;margin:0 0 4px}
.verdict{font-size:1.2rem;font-weight:750}
.verdict.ok{color:var(--ok)}.verdict.bad{color:var(--bad)}.verdict.wait{color:var(--wait)}
.progress{color:var(--muted);font-size:14px}
.bar{height:6px;background:var(--soft);border-radius:99px;overflow:hidden;margin:10px 0 6px}
.bar i{display:block;height:100%;background:var(--ink)}
.repostat{border-top:1px solid var(--line);padding:12px 0 4px;margin-top:10px}
.repostat .rhead{display:flex;flex-wrap:wrap;gap:6px 12px;align-items:baseline}
.lights{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:6px 16px;margin:8px 0}
.light{display:flex;align-items:flex-start;gap:7px;font-size:14px;color:var(--muted)}
.light i{flex:none;width:10px;height:10px;border-radius:50%;margin-top:6px;background:transparent;border:1.5px solid var(--muted)}
.light.ok i{background:var(--ok);border-color:var(--ok)} .light.wait i{background:var(--wait);border-color:var(--wait)} .light.bad i{background:var(--bad);border-color:var(--bad)}
.light b{display:block;color:var(--ink);font-weight:600}
.next{font-size:14px;margin:4px 0 0}
details{margin-top:12px}
summary{cursor:pointer;color:var(--muted);font-weight:600;font-size:14px}
.foot{max-width:780px;margin:0 auto;padding:0 24px 40px;color:var(--muted);font-size:14px}
@media (max-width:640px){.top{padding:12px 16px}main{padding:28px 16px}.step{padding-left:42px}.step .num{width:28px;height:28px}.step::after{left:13px}.body{padding:14px}}
@media (prefers-reduced-motion:no-preference){.body{animation:in .16s ease-out}@keyframes in{from{opacity:0;transform:translateY(-2px)}}}
`;

export const WIZARD_JS = `"use strict";
let S = null, busy = false, poll = null;
const open = JSON.parse(sessionStorage.getItem("crashpad.open") || "{}");
const inspecting = new Set();
const DRAFT = "crashpad.triggerUrlDraft";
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
const ext = (href, text) => h("a", { href, target: "_blank", rel: "noopener", text });

// ---------------------------------------------------------------- server calls and errors

class Problem extends Error { constructor(message, action) { super(message); this.action = action; } }
async function api(method, path, body) {
  let r;
  try {
    r = await fetch(path, { method, headers: { "content-type": "application/json", "x-crashpad-csrf": S ? S.csrf : "" }, body: body === undefined ? undefined : JSON.stringify(body), credentials: "same-origin" });
  } catch {
    throw new Problem("Crashpad couldn't be reached. Check your internet connection and try again. Your saved progress isn't affected.");
  }
  const j = await r.json().catch(() => ({}));
  if (r.ok) return j;
  if (r.status === 401 && /sign in/i.test(j.error || "")) throw new Problem("Your Crashpad session has ended. Sign in with GitHub again; your saved progress is kept.", ["Sign in with GitHub", "/auth/github/start"]);
  if (r.status === 403 && /CSRF/i.test(j.error || "")) throw new Problem("This page is out of date (it was open while you signed in or out elsewhere). Reload it; your saved progress is kept.", ["Reload", location.pathname]);
  if (r.status >= 500) throw new Problem("Crashpad hit an internal error and nothing was changed. Try again in a minute. If it keeps happening, the service owner can find the details in the service log.");
  throw new Problem(j.error || ("The request failed (" + r.status + ")."));
}
function showError(e) {
  const el = $("error");
  el.hidden = !e;
  el.replaceChildren();
  if (!e) return;
  el.append(h("strong", { text: "Something needs attention. " }), e.message || String(e));
  if (e.action) el.append(" ", h("a", { href: e.action[1], text: e.action[0] }));
  el.scrollIntoView({ block: "nearest" });
}
async function act(fn) {
  if (busy) return;
  busy = true; showError(null);
  document.querySelectorAll("button").forEach((b) => (b.disabled = true));
  try { await fn(); } catch (e) { showError(e); } finally { busy = false; await load(); }
}
async function load() {
  try {
    const r = await fetch("/api/onboarding/state", { credentials: "same-origin" });
    if (!r.ok) throw new Problem("Crashpad couldn't load your setup (" + r.status + "). Reload the page; your saved progress is kept.", ["Reload", location.pathname]);
    S = await r.json();
    render();
    autoInspect();
  } catch (e) { showError(e instanceof Problem ? e : new Problem("Crashpad couldn't be reached. Check your connection, then reload. Your saved progress isn't affected.", ["Reload", location.pathname])); }
}
window.addEventListener("focus", () => { if (!busy) load(); });
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && !busy) load(); });
document.addEventListener("DOMContentLoaded", () => {
  const q = new URLSearchParams(location.search);
  if (q.get("error") === "signin-state") setTimeout(() => showError(new Problem("GitHub sign-in didn't finish: the sign-in link expired or was used twice. Click Sign in with GitHub again.")), 0);
  if (q.has("error") || q.has("signin")) history.replaceState(null, "", location.pathname);
  load();
});

// Re-rendering must not lose what the user typed or opened. Kept in memory (and the trigger
// URL draft in sessionStorage); the token field is never stored anywhere in the browser.
function keepUi() {
  const values = {};
  document.querySelectorAll("input[id]").forEach((i) => { if (i.type === "text" || i.type === "number") values[i.id] = i.value; });
  const det = {};
  document.querySelectorAll("details[data-k]").forEach((d) => (det[d.dataset.k] = d.open));
  const tok = $("token") ? $("token").value : "";
  const focus = document.activeElement && document.activeElement.id;
  return () => {
    for (const [id, v] of Object.entries(values)) { const i = $(id); if (i && v) i.value = v; }
    if (tok && $("token")) $("token").value = tok;
    document.querySelectorAll("details[data-k]").forEach((d) => { if (d.dataset.k in det) d.open = det[d.dataset.k]; });
    if (focus && $(focus)) $(focus).focus();
  };
}
function toggle(key) { open[key] = !open[key]; sessionStorage.setItem("crashpad.open", JSON.stringify(open)); render(); }
function det(key, summary, ...kids) { return h("details", { "data-k": key }, h("summary", { text: summary }), kids); }

function render() {
  const restore = keepUi();
  renderWho();
  const model = progress();
  renderStatus(model);
  renderSteps(model);
  restore();
  clearTimeout(poll);
  const waiting = S.connection && S.connection.test && S.connection.test.running;
  const prOpen = (S.repos || []).some((r) => r.selected && (r.checks.workflow === "setup-pr-open" || (r.checks.workflow === "on-default-branch" && r.checks.execution !== "verified")));
  if (waiting || prOpen) poll = setTimeout(() => { if (!busy) load(); }, 10000);
}

function renderWho() {
  const who = $("who"); who.replaceChildren();
  if (S.signedIn) who.append(h("span", { text: "GitHub: " + S.user.login }), h("button", { class: "link", onclick: () => act(() => api("POST", "/api/onboarding/signout", {})), text: "Sign out" }));
}

const selected = () => (S.repos || []).filter((r) => r.selected);
/** Generated workflow files handed to the owner, by repository (kept in the page only). */
const manual = {};

// ---------------------------------------------------------------- per-repository status

function claudeState(r) {
  const c = r.checks.claude, err = S.connection && S.connection.lastError;
  if (c === "handoff-verified") return ["ok", "Claude handoff verified", "Your task pushed a test branch to this repository and Crashpad read it from GitHub."];
  if (c === "launched") return ["wait", "Claude test running", "Waiting for your task to push its test branch. This page checks again by itself."];
  if (c === "connected-untested" && err && ["invalid-token", "not-found", "forbidden"].includes(err.failure)) return ["bad", "Claude task needs attention", err.message];
  if (c === "connected-untested") return ["wait", "Claude task configured", "Optional: not yet tested for this repository. A test proves your task can push here (step 7)."];
  return ["", "Repairs not set up (optional)", "Checks work without Claude. Connect a Claude cloud task later to offer Repair with Claude (steps 5 to 7)."];
}
function checksState(r) {
  const c = r.checks;
  if (c.workflow === "on-default-branch" && c.execution === "verified") return ["ok", "Cloud checks working", "The workflow is merged and a check run reported" + (r.firstReport ? " on " + new Date(r.firstReport.at).toLocaleDateString() : "") + "."];
  if (c.workflow === "setup-pr-open") return ["wait", "Setup pull request open", c.execution === "verified" ? "Its check ran successfully. Review and merge it." : "Waiting for its first Crashpad check, then review and merge it."];
  if (c.workflow === "on-default-branch") return ["wait", "Workflow merged", "Waiting for the first check run to report. Open or update a pull request."];
  if (r.checks.cloudEnabled && r.checks.workflow === "missing") return ["wait", "Workflow not added yet", "Add the workflow file on GitHub (step 4), then this updates by itself."];
  if (r.workflowsPermission && r.workflowsPermission !== "write") return ["", "Cloud checks not set up", "Add the workflow file yourself (step 4); the App can't open a setup pull request without the Workflows permission."];
  return ["", "Cloud checks not set up", "Open a setup pull request or add the workflow file yourself (step 4)."];
}
function coverage(r) {
  const i = r.inspection;
  if (!i) return null;
  if (!i.supported) return "unsupported";
  const missing = Object.values(i.areas).some((a) => a !== "detected") || i.missing.length > 0 || i.complete === false || (i.skipped || []).length > 0;
  return missing ? "partial" : "complete";
}
function overall(r) {
  if (coverage(r) === "unsupported") return ["bad", "Blocked", r.inspection.blockers[0] || "This project isn't supported in the beta."];
  const cl = claudeState(r), ch = checksState(r);
  if (ch[0] === "bad") return ["bad", "Blocked", ch[2]];
  if (r.ready) return coverage(r) === "partial" ? ["wait", "Ready for checks, partial coverage", "Some areas can't be checked yet (see step 3). Passing checks don't cover those areas."] : ["ok", "Ready for checks", coverage(r) === null ? "Coverage will show once Crashpad has read the repository." : r.repairReady ? "Failing Crashpad checks show a Repair with Claude button." : "Pull requests are checked on GitHub Actions. Repairs with Claude are optional (steps 5 to 7)."];
  return ["", "In progress", r.next];
}

const STEP_TITLES = ["Sign in with GitHub", "Give Crashpad access to your repositories", "Choose repositories to check", "Set up cloud checks in each repository", "Optional: choose how repairs are proposed", "Optional: create and connect your Claude cloud task", "Optional: test the Claude handoff for each repository"];
const REQUIRED = 4;
function progress() {
  const signed = !!S.signedIn, access = signed && (S.repos || []).length > 0, chosen = access && selected().length > 0;
  const sel = selected();
  // Checks need only GitHub; Claude is optional and comes after.
  const checks = chosen && sel.length > 0 && sel.every((r) => r.checks.workflow === "on-default-branch" && r.checks.execution === "verified");
  const subscribed = S.choice === "subscription", connected = subscribed && !!S.connection;
  const handoff = connected && sel.length > 0 && sel.every((r) => r.checks.claude === "handoff-verified");
  const done = [signed, access, chosen, checks, subscribed, connected, handoff];
  const req = done.slice(0, REQUIRED).indexOf(false);
  const opt = done.slice(REQUIRED).indexOf(false);
  return { done, current: req !== -1 ? req : opt !== -1 ? REQUIRED + opt : 7, checksReady: req === -1 };
}

function renderStatus(m) {
  const box = $("status"); box.replaceChildren();
  const n = m.done.slice(0, REQUIRED).filter(Boolean).length;
  const panel = h("div", { class: "panel" });
  const head = h("div", { class: "overall" });
  if (!S.signedIn) head.append(h("span", { class: "verdict", text: "Not started" }), h("span", { class: "progress", text: "Step 1 of " + REQUIRED + ": sign in with GitHub." }));
  else if (m.checksReady && m.current >= 7) head.append(h("span", { class: "verdict ok", text: "Setup complete" }), h("span", { class: "progress", text: "Checks are set up, and so are optional repairs with Claude." }));
  else if (m.checksReady) head.append(h("span", { class: "verdict ok", text: "Checks set up" }), h("span", { class: "progress", text: "Pull requests are checked. Optional next: repairs with Claude (steps 5 to 7)." }));
  else head.append(h("span", { class: "verdict", text: "Step " + (m.current + 1) + " of " + REQUIRED }), h("span", { class: "progress", text: STEP_TITLES[m.current] + "." }));
  const fill = h("i");
  fill.style.width = Math.round((n / REQUIRED) * 100) + "%"; // CSSOM, allowed by the page's CSP (style attributes are not)
  panel.append(head, h("div", { class: "bar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": String(REQUIRED), "aria-valuenow": String(n), "aria-label": "Setup progress for checks" }, fill));
  if (S.signedIn) {
    panel.append(h("div", { class: "lights" },
      h("span", { class: "light ok" }, h("i"), h("span", {}, h("b", { text: "GitHub connected" }), "Signed in as " + S.user.login + ".")),
      h("span", { class: "light " + ((S.repos || []).length ? "ok" : "") }, h("i"), h("span", {}, h("b", { text: (S.repos || []).length ? "Repository access granted" : "No repository access yet" }), (S.repos || []).length ? (S.repos.length + " repositor" + (S.repos.length === 1 ? "y" : "ies") + " shared with the Crashpad App.") : "Install the App and choose repositories (step 2)."))));
    for (const r of selected()) {
      const o = overall(r), ch = checksState(r), cl = claudeState(r);
      panel.append(h("div", { class: "repostat" },
        h("div", { class: "rhead" }, h("strong", { text: r.repo }), h("span", { class: "verdict " + o[0], text: o[1] })),
        h("div", { class: "lights" },
          h("span", { class: "light " + ch[0] }, h("i"), h("span", {}, h("b", { text: ch[1] }), ch[2])),
          h("span", { class: "light " + cl[0] }, h("i"), h("span", {}, h("b", { text: cl[1] }), cl[2]))),
        h("p", { class: "next" }, h("b", { text: "Next: " }), r.ready ? r.next : o[0] === "ok" ? o[2] : r.next)));
    }
    for (const e of S.syncErrors || []) panel.append(h("p", { class: "note bad", text: "Your repository list may be out of date: " + e + ". Crashpad retries by itself; reload in a minute." }));
  }
  box.append(panel);
}

// ---------------------------------------------------------------- steps

function step(i, m, summary, body, opts) {
  const state = (opts && opts.blocked) ? "blocked" : m.done[i] && i !== m.current ? "done" : i === m.current ? "current" : "later";
  const key = "s" + (i + 1);
  const li = h("li", { class: "step " + state + (open[key] ? " open" : ""), "aria-current": state === "current" ? "step" : null });
  const head = h("div", { class: "head" }, h("span", { class: "num", "aria-hidden": "true", text: state === "done" ? "\\u2713" : state === "blocked" ? "!" : String(i + 1) }), h("h2", { text: STEP_TITLES[i] }), h("span", { class: "tag", text: state === "done" ? "Done" : state === "current" ? "Current step" : state === "blocked" ? "Blocked" : "" }), summary ? h("span", { class: "sum", text: summary }) : null);
  if (state === "done" || state === "later") head.append(h("button", { class: "link", "aria-expanded": open[key] ? "true" : "false", onclick: () => toggle(key), text: open[key] ? "Hide" : state === "done" ? "Review or change" : "Show" }));
  li.append(head, h("div", { class: "body" }, body));
  return li;
}
function outcome(success, failure) {
  return h("div", { class: "outcome" }, h("p", {}, h("b", { text: "Done when: " }), success), h("p", {}, h("b", { text: "If it doesn't work: " }), failure));
}

function renderSteps(m) {
  const s = $("steps"); s.replaceChildren();
  s.append(step(0, m, S.signedIn ? S.user.login : "", signInBody()));
  s.append(step(1, m, (S.repos || []).length ? S.repos.length + " shared" : "", accessBody()));
  s.append(step(2, m, selected().map((r) => r.repo).join(", "), reposBody(), { blocked: selected().some((r) => coverage(r) === "unsupported") }));
  s.append(step(3, m, "", cloudBody(), { blocked: selected().some((r) => checksState(r)[0] === "bad") && m.current >= 3 }));
  s.append(h("li", { class: "divider", "aria-hidden": "true" }, h("span", { text: "Optional: repairs with Claude. Checks work without these steps." })));
  s.append(step(4, m, S.choice === "subscription" ? "Your Claude subscription" : "", choiceBody()));
  s.append(step(5, m, S.connection ? "Task " + S.connection.triggerId : "", taskBody()));
  s.append(step(6, m, "", testBody()));
}

function signInBody() {
  const why = h("p", { class: "why", text: "Crashpad uses your GitHub sign-in only to see which repositories you've shared with the Crashpad App, and to check you have write access before changing settings. It never sees your GitHub password." });
  if (S.signedIn) return [why, h("p", { text: "Signed in as " + S.user.login + ". To use another account, sign out at the top right." })];
  const fail = "If GitHub shows an error, or you come back here without being signed in, click Sign in with GitHub again. If GitHub asks you to authorize Crashpad, approve it.";
  if (S.signInMethod === "redirect") return [why, h("div", { class: "row" }, h("a", { class: "btn", href: "/auth/github/start", text: "Sign in with GitHub" })), outcome("you come back to this page and see \\u201cGitHub connected\\u201d at the top.", fail)];
  const d = S.device;
  const out = [why];
  if (d) {
    out.push(h("p", {}, "On GitHub, enter the code ", h("kbd", { text: d.userCode }), ", then return to this tab. It updates by itself."), h("div", { class: "row" }, h("a", { class: "btn", href: d.verificationUri, target: "_blank", rel: "noopener", text: "Open GitHub" }), copyBtn(d.userCode, "Copy code")));
    devicePoll();
  } else out.push(h("div", { class: "row" }, h("button", { onclick: () => act(() => api("POST", "/api/onboarding/device/start", {})), text: "Sign in with GitHub" })));
  out.push(outcome("this page shows \\u201cGitHub connected\\u201d at the top.", "If the code expires, click Sign in with GitHub again for a new one."));
  return out;
}
let deviceTimer = null;
function devicePoll() {
  clearTimeout(deviceTimer);
  deviceTimer = setTimeout(async () => { try { const r = await api("POST", "/api/onboarding/device/poll", {}); if (r.status === "signed-in") return load(); devicePoll(); } catch (e) { showError(e); } }, 5000);
}

function accessBody() {
  const out = [
    h("p", { class: "why", text: "Install the Crashpad GitHub App on your account or organization, and choose the existing repositories it may check. You don't need to create any special repository for Crashpad." }),
    h("ol", { class: "plain" },
      h("li", { text: "Click Install on GitHub (on later visits, the same button opens the App's settings)." }),
      h("li", { text: "Choose the account, then under Repository access pick Only select repositories and choose the repositories you want checked." }),
      h("li", { text: "Click Install (or Save), then come back to this tab." })),
  ];
  if (S.app && S.app.installUrl) out.push(h("div", { class: "row" }, h("a", { class: "btn" + ((S.repos || []).length ? " quiet" : ""), href: S.app.installUrl, target: "_blank", rel: "noopener", text: (S.repos || []).length ? "Change repository access on GitHub" : "Install on GitHub" }), h("button", { class: "quiet", onclick: () => act(async () => {}), text: "Check again" })));
  if (S.signedIn && !S.tokenFresh) out.push(h("p", { class: "note" }, "Your GitHub sign-in has expired, so newly installed accounts may not appear. ", h("a", { href: "/auth/github/start", text: "Sign in again" }), "."));
  out.push(outcome("your repositories appear in step 3 (Crashpad asks GitHub directly, so this also works if a notification from GitHub was missed).", "click Check again. If a repository is still missing, open the App's settings on GitHub and make sure it's selected under Repository access."));
  return out;
}

const AREA = { database: "Database", api: "API contracts", config: "Startup and configuration", permissions: "Permissions", workflows: "Workflows" };
function reposBody() {
  const list = h("div");
  for (const r of S.repos || []) {
    const id = "repo-" + r.repo.replace(/[^a-z0-9]/gi, "-");
    const box = h("input", { type: "checkbox", id, checked: r.selected, onchange: (e) => act(async () => {
      const sel = new Set(selected().map((x) => x.repo)); e.target.checked ? sel.add(r.repo) : sel.delete(r.repo);
      await api("POST", "/api/onboarding/select", { repos: [...sel] });
      if (e.target.checked && !r.inspection) await api("POST", "/api/onboarding/inspect", { repo: r.repo });
    }) });
    const item = h("div", { class: "repo" }, h("label", { class: "chk", for: id }, box, h("span", { class: "name", text: r.repo })));
    if (r.selected) item.append(inspection(r));
    list.append(item);
  }
  return [
    h("p", { class: "why", text: "Tick the repositories you want Crashpad to check. Crashpad then reads each one's files (it doesn't run anything here) to find what it can check: migrations, API contracts, startup, and any scenarios you've written." }),
    list,
    outcome("each ticked repository shows the areas Crashpad found.", "if a repository is marked as not supported, it isn't a Node.js/TypeScript project with a package.json at its root. Untick it."),
    det("cov", "What partial coverage means",
      h("p", { text: "Crashpad only checks what it can find or what you've described. Without an OpenAPI document it can't check API contracts. Without scenarios (crashpad.http.json) it can't check permissions or workflows, because it won't invent your business rules." }),
      h("p", { text: "Areas it can't check are listed on every check as not covered. A passing check is never a clean bill of health for those areas." }),
      h("p", { text: "Scenarios or settings saved with Crashpad on a computer aren't available to cloud runs. Put scenarios in the repository to use them." })),
  ];
}
function inspection(r) {
  const i = r.inspection;
  if (!i && r.inspectError) return h("div", h("p", { class: "note bad", text: "Crashpad couldn't read this repository's files, so nothing about it was checked: " + r.inspectError.message }),
    h("div", { class: "row" }, h("button", { class: "quiet", onclick: () => act(() => api("POST", "/api/onboarding/inspect", { repo: r.repo })), text: "Try reading it again" })));
  if (!i) return h("p", { class: "hint", text: inspecting.has(r.repo) ? "Reading the repository's files\\u2026" : "Not read yet." });
  const out = h("div");
  if (!i.supported) { out.append(h("p", { class: "note bad", text: "Not supported in the beta: " + i.blockers.join(" ") })); return out; }
  out.append(h("div", { class: "areas", "aria-label": "Areas Crashpad can check" }, Object.entries(i.areas).map(([a, s]) => h("span", { class: "area" + (s === "detected" ? " on" : ""), text: AREA[a] + (s === "detected" ? "" : s === "not-inspected" ? ": couldn't be read" : ": not covered") }))));
  if (coverage(r) === "partial") out.append(h("p", { class: "hint", text: "Partial coverage: the areas marked not covered won't be checked." + ((i.skipped || []).length ? " Areas marked couldn't be read are unknown, not passed." : "") }));
  if ((i.skipped || []).length) out.append(h("p", { class: "note wait", text: "Some files exist but weren't read, so Crashpad can't say what they contain: " + i.skipped.slice(0, 5).map((x) => x.path + " (" + x.reason + ")").join("; ") + (i.skipped.length > 5 ? "; and " + (i.skipped.length - 5) + " more." : ".") }));
  if (i.blockers.length) out.append(h("p", { class: "note bad", text: i.blockers.join(" ") }));
  out.append(det("found-" + r.repo, "What Crashpad found and what it can't check",
    h("h3", { text: "Found" }), h("ul", { class: "plain" }, i.facts.map((f) => h("li", { text: f }))),
    i.missing.length ? [h("h3", { text: "Not checked" }), h("ul", { class: "plain" }, i.missing.map((x) => h("li", { text: (AREA[x.area] || x.area) + ": " + x.message })))] : null));
  return out;
}
async function autoInspect() {
  for (const r of selected()) {
    if (r.inspection || inspecting.has(r.repo)) continue;
    inspecting.add(r.repo);
    try { await api("POST", "/api/onboarding/inspect", { repo: r.repo }); } catch (e) { /* shown on the next action */ }
    if (!busy) await load();
  }
}

function choiceBody() {
  return [
    h("p", { class: "why", text: "When a check fails, you can ask your own Claude Code cloud task to propose a fix. It runs in your Claude account. Crashpad never needs an API key." }),
    h("ul", { class: "plain" },
      h("li", { text: "Ordinary checks don't use Claude." }),
      h("li", { text: "Each repair you request, and each connection test, starts a Claude session that uses your plan's subscription usage. Your plan's limits apply." }),
      h("li", { text: "Automatic repair is off. Repairs start only when someone with write access clicks Repair with Claude on a failing check, unless you turn automatic repair on for a repository later." })),
    h("div", { class: "row" }, h("button", { class: S.choice === "subscription" ? "quiet" : "", onclick: () => act(() => api("POST", "/api/onboarding/choice", { choice: "subscription" })), text: "Use my Claude subscription" })),
    outcome("this step shows \\u201cYour Claude subscription\\u201d.", "you need a Claude plan that includes Claude Code on the web (Pro, Max, Team or Enterprise)."),
    det("other", "Other ways to run Crashpad", h("p", { class: "hint", text: "Crashpad can also run on your own computer with a companion (crashpad connect). That needs the computer to stay on, and isn't part of this setup." })),
  ];
}

function copyBtn(text, label) {
  const b = h("button", { class: "quiet inline", type: "button", onclick: async () => { try { await navigator.clipboard.writeText(text); b.textContent = "Copied"; setTimeout(() => (b.textContent = label), 2000); } catch { showError(new Problem("Your browser blocked copying. Select the text and copy it with your keyboard.")); } }, text: label });
  return b;
}
function taskBody() {
  const c = S.connection;
  const repos = selected().map((r) => r.repo);
  const guide = [
    h("p", { class: "why", text: "You create the task in your Claude account, then give Crashpad its trigger URL and token. Anthropic has no API for creating tasks, so this part happens on claude.ai." }),
    h("ol", { class: "plain" },
      h("li", {}, "Copy Crashpad's task instructions: ", copyBtn(S.taskInstruction, "Copy instructions"), " (you don't need to write or change them)."),
      h("li", {}, ext(S.routinesPage, "Open Claude's tasks page"), " (claude.ai/code/routines) and click New task (on some accounts, New routine)."),
      h("li", { text: "Name it, for example \\u201cCrashpad repairs\\u201d, and paste the instructions into the prompt box." }),
      h("li", {}, "Under Repositories, add: ", repos.length ? h("strong", { text: repos.join(", ") }) : "the repositories you chose in step 3", ". ", repos.length ? copyBtn(repos.join("\\n"), "Copy names") : null, " If one is missing from Claude's list, give Claude's GitHub app access to it first."),
      h("li", { text: "Leave the environment as it is (Limited network, with package managers allowed) and don't change the branch setting: Claude only pushes claude/ branches." }),
      h("li", { text: "Remove every connector from this task; it doesn't need them." }),
      h("li", { text: "Skip the schedule and save the task." }),
      h("li", { text: "Open the task again and click Edit. Under Triggers, click Add another trigger (or +), choose API, then click Generate token." }),
      h("li", { text: "Copy the trigger URL into Trigger URL below, and the token into Trigger token. Claude shows the token only once; if you lose it, click Regenerate on the trigger." })),
    det("instr", "Show the instructions text", h("div", { class: "instr", text: S.taskInstruction })),
  ];
  const urlInput = h("input", { id: "url", name: "url", type: "text", required: true, autocomplete: "off", spellcheck: "false", placeholder: "https://api.anthropic.com/v1/claude_code/routines/trig_\\u2026/fire", value: sessionStorage.getItem(DRAFT) || "", oninput: (e) => sessionStorage.setItem(DRAFT, e.target.value) });
  const form = h("form", { onsubmit: (e) => { e.preventDefault(); const f = new FormData(e.target); act(async () => { await api("POST", "/api/onboarding/connection", { triggerUrl: f.get("url"), token: f.get("token") }); sessionStorage.removeItem(DRAFT); e.target.reset(); }); } },
    h("label", { for: "url", text: "Trigger URL" }), urlInput,
    h("label", { for: "token", text: "Trigger token" }), h("input", { id: "token", name: "token", type: "password", required: true, autocomplete: "off", placeholder: "sk-ant-oat01-\\u2026" }),
    h("p", { class: "hint", text: "Crashpad encrypts the token and keeps it on its server. It's never shown again. This page keeps the URL you typed if you switch tabs or reload; for safety it doesn't keep the token after a reload. The token can only start this one task: it can't read your sessions." }),
    h("div", { class: "row" }, h("button", { type: "submit", text: c ? "Replace token" : "Connect task" })));
  const result = outcome("this step shows \\u201cConnected to task trig_\\u2026\\u201d. That means the task is configured; step 7 proves it works for each repository.", "Crashpad explains what's wrong with the URL or token right here. The URL must start with https://api.anthropic.com/ (not claude.ai), and the token with sk-ant-oat01- (an API key won't work).");
  if (!c) return [guide, form, result];
  return [
    h("p", { class: "note ok", text: "Connected to task " + c.triggerId + " since " + new Date(c.createdAt).toLocaleString() + ". The token is stored encrypted and isn't shown." }),
    c.lastError ? h("p", { class: "note bad", text: "Last problem when starting the task: " + c.lastError.message }) : null,
    det("replace", "Replace the token, see the instructions again, or disconnect", guide, form,
      h("div", { class: "row" }, h("button", { class: "danger", onclick: () => { if (confirm("Disconnect this Claude task? Repairs can't be requested until you connect a task again.")) act(() => api("DELETE", "/api/onboarding/connection", {})); }, text: "Disconnect" }))),
  ];
}

function cloudBody() {
  const out = [h("p", { class: "why", text: "Each repository needs one file, .github/workflows/crashpad.yml. It runs Crashpad's checks on that repository's GitHub Actions for every pull request (and verifies proposed repairs, if you set them up). It stores no secrets. Choose one way to add it: Crashpad opens a setup pull request for you, or you add the file yourself on GitHub. Either way, nothing reaches your default branch until you commit or merge it. Claude isn't needed for checks." })];
  if (S.serviceReady && (!S.serviceReady.publicUrl || !S.serviceReady.commit)) out.push(h("p", { class: "note bad", text: "This Crashpad service isn't fully configured (its public URL or deployed commit is unknown), so it can't write the workflow. The service owner needs to set CRASHPAD_PUBLIC_URL and redeploy." }));
  for (const r of selected()) {
    const box = h("div", { class: "repo" }, h("div", { class: "name", text: r.repo }));
    const c = r.checks;
    if (c.workflow === "missing") {
      if (r.workflowsPermission && r.workflowsPermission !== "write") box.append(h("p", { class: "note bad", text: "Blocked: GitHub only lets an App add workflow files if it has the \\u201cWorkflows: Read and write\\u201d permission. The App's owner adds it in the App's settings under Permissions & events, and then the account that installed the App accepts the new permission on GitHub. Then reload this page." }));
      const noPerm = !!(r.workflowsPermission && r.workflowsPermission !== "write");
      box.append(h("div", { class: "row" },
        h("button", { class: noPerm ? "quiet" : "", disabled: noPerm || coverage(r) === "unsupported", onclick: () => act(() => api("POST", "/api/onboarding/repos/setup", { repo: r.repo })), text: "Open setup pull request" }),
        h("button", { class: noPerm ? "" : "quiet", disabled: coverage(r) === "unsupported", onclick: () => act(async () => { manual[r.repo] = await api("POST", "/api/onboarding/repos/manual-workflow", { repo: r.repo }); }), text: "Add the workflow file yourself" })));
      const mw = manual[r.repo];
      if (mw) {
        box.append(h("p", {}, "GitHub's new-file page opens with the file filled in. Commit it as it is, directly to " + mw.defaultBranch + " or through a pull request. Crashpad trusts the workflow only if it matches this file exactly."));
        box.append(h("div", { class: "row" }, h("a", { class: "btn", href: mw.newFileUrl, target: "_blank", rel: "noopener", text: "Open GitHub's new-file page" }), copyBtn(mw.content, "Copy the file")));
        box.append(det("wf-" + r.repo, "Show the file (" + mw.path + ")", h("pre", { class: "code", text: mw.content })));
      }
    } else if (c.workflow === "setup-pr-open" && r.setupPr) {
      box.append(h("p", {}, "Setup pull request ", ext(r.setupPr.url, "#" + r.setupPr.number), " is open. Its own Crashpad check is the first cloud run. When it has finished, review the pull request and merge it."));
      box.append(h("div", { class: "row" }, h("a", { class: "btn", href: r.setupPr.url, target: "_blank", rel: "noopener", text: "Review the setup pull request" })));
    } else if (c.workflow === "missing") {
      /* handled above */
    } else box.append(h("p", { text: "The workflow is on the default branch." }));
    const st = checksState(r);
    box.append(h("p", { class: "hint", text: st[1] + ": " + st[2] }));
    box.append(advanced(r));
    if (r.errors.length) box.append(h("p", { class: "note bad", text: "Crashpad couldn't read this repository's status from GitHub: " + r.errors.join(" ") + " Reload in a minute." }));
    out.push(box);
  }
  out.push(outcome("each repository shows \\u201cCloud checks working\\u201d: the workflow is on the default branch and a check run has reported. That is everything checks need.", "if the Crashpad check fails or never starts, open the pull request's Checks tab and the \\u201cCrashpad\\u201d workflow run; the log says why. Make sure GitHub Actions is enabled for the repository. If you edited the workflow file, Crashpad doesn't trust it: add it again exactly as generated."));
  return out;
}

function testBody() {
  const out = [h("p", { class: "why", text: "A test proves your Claude task can push to a repository and that Crashpad sees what it pushed. It's done per repository, because your task may not include every repository." })];
  out.push(h("p", { class: "note", text: "Each test starts a real session of your task and uses a small amount of your Claude subscription usage. Test once, and if nothing arrives, open the session to see why before testing again." }));
  if (!S.connection) { out.push(h("p", { class: "hint", text: "Connect your Claude task first (step 5)." })); return out; }
  for (const r of selected()) {
    const t = S.connection.test, mine = t && t.repo === r.repo, v = (S.connection.verified || {})[r.repo];
    const box = h("div", { class: "repo" }, h("div", { class: "name", text: r.repo }));
    if (mine && t.running) box.append(h("p", { class: "note" }, "Test running", t.sessionUrl ? [" (", ext(t.sessionUrl, "open the session"), ")"] : "", ". Starting a session doesn't prove the handoff yet. " + t.message));
    else if (v) box.append(h("p", { class: "note ok", text: mine && t.handoffVerifiedAt ? t.message : "Handoff verified on " + new Date(v.at).toLocaleString() + ": your task pushed a test branch here and Crashpad read it from GitHub." }));
    else if (mine && !t.handoffVerifiedAt) box.append(h("p", { class: "note bad" }, "Last test didn't verify the handoff: " + t.message, t.sessionUrl ? [" ", ext(t.sessionUrl, "Open the session")] : ""));
    box.append(h("div", { class: "row" }, h("button", { class: v ? "quiet" : "", onclick: () => act(() => api("POST", "/api/onboarding/connection/test", { repo: r.repo })), text: v ? "Test again" : "Test connection" })));
    out.push(box);
  }
  out.push(outcome("the repository shows \\u201cClaude handoff verified\\u201d. The task pushed an empty claude/crashpad-handoff-\\u2026 branch, Crashpad read it from GitHub, and then deleted it.", "if no branch arrives within 30 minutes, open the session from this page. Usually the task doesn't include this repository, or Claude's GitHub app can't access it. Fix that in the task, then test again."));
  return out;
}

function advanced(r) {
  const p = r.policy;
  const id = "auto-" + r.repo.replace(/[^a-z0-9]/gi, "-"), mid = "max-" + r.repo.replace(/[^a-z0-9]/gi, "-");
  const auto = h("input", { type: "checkbox", id, checked: p.autoRepair });
  const max = h("input", { type: "number", id: mid, min: "0", max: "10", value: String(p.maxRepairsPerPr) });
  return det("adv-" + r.repo, "Advanced settings",
    h("label", { class: "chk", for: id }, auto, h("span", { text: "Start a repair automatically when a check fails (off by default). This uses your Claude usage without asking each time. Pull requests from forks are never repaired." })),
    h("label", { for: mid, text: "Most repairs per pull request" }), max,
    h("div", { class: "row" }, h("button", { class: "quiet", onclick: () => act(() => api("POST", "/api/onboarding/repos/settings", { repo: r.repo, autoRepair: auto.checked, maxRepairsPerPr: Number(max.value) })), text: "Save settings" }),
      r.checks.cloudEnabled ? h("button", { class: "danger", onclick: () => act(() => api("POST", "/api/onboarding/repos/settings", { repo: r.repo, cloudEnabled: false })), text: "Turn off cloud checks" }) : null),
    r.checks.cloudEnabled ? docsSkip(r) : null);
}

function docsSkip(r) {
  const did = "docs-" + r.repo.replace(/[^a-z0-9]/gi, "-");
  const box = h("textarea", { id: did, rows: "3", placeholder: "docs/\\nREADME.md" });
  box.value = (r.docsOnlyPaths || []).join("\\n");
  return h("div", { class: "docs-skip" },
    h("label", { for: did, text: "Skip checks for documentation-only pull requests (off by default; repository admins only)" }),
    h("p", { class: "hint", text: "List the paths that are only documentation in this repository, one per line: a folder ending in / (docs/) or an exact file (README.md). A pull request that changes nothing outside them completes as neutral, and says nothing was verified. Don't list files your application reads at runtime, such as Markdown content or prompts. Leave empty to check every pull request." }),
    box,
    h("div", { class: "row" }, h("button", { class: "quiet", onclick: () => act(() => api("POST", "/api/onboarding/repos/settings", { repo: r.repo, docsOnlyPaths: box.value.split("\\n") })), text: "Save documentation paths" })));
}
`;
