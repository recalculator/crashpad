// "CI — Overall": one result for every job the CI workflow's `overall` job needs.
//
//   NEEDS='{"test":{"result":"success"},…}' ALLOWED_SKIPS="job-a,job-b" node .github/scripts/ci-overall.mjs
//
// NEEDS is `toJSON(needs)` from the workflow. Each job's result is success, failure,
// cancelled or skipped (a matrix job is success only if every leg succeeded). The aggregate
// passes only if every job succeeded, or was skipped and is listed in ALLOWED_SKIPS.
// Failures, cancellations, unexpected skips, unknown results and an empty `needs` all fail.

export function evaluate(needs, allowedSkips = []) {
  const jobs = Object.entries(needs ?? {});
  if (!jobs.length) return { ok: false, lines: ["no jobs to wait for: `needs` is empty, so nothing was verified"] };
  const lines = [];
  let ok = true;
  for (const [job, v] of jobs) {
    const result = v?.result ?? "unknown";
    if (result === "success") lines.push(`ok      ${job}: success`);
    else if (result === "skipped" && allowedSkips.includes(job)) lines.push(`ok      ${job}: skipped (allowed in ALLOWED_SKIPS)`);
    else {
      ok = false;
      lines.push(`FAILED  ${job}: ${result}${result === "skipped" ? " (not an allowed skip)" : ""}`);
    }
  }
  return { ok, lines };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let needs;
  try {
    needs = JSON.parse(process.env.NEEDS ?? "");
  } catch {
    console.error("NEEDS is not valid JSON");
    process.exit(1);
  }
  const allowed = (process.env.ALLOWED_SKIPS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const { ok, lines } = evaluate(needs, allowed);
  for (const l of lines) console.log(l);
  console.log(ok ? "CI — Overall: every required job succeeded." : "CI — Overall: failed. See the jobs marked FAILED above.");
  process.exit(ok ? 0 : 1);
}
