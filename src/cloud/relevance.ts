/**
 * Documentation skipping: off unless a repository's owner turns it on.
 *
 * File types don't show what's safe to skip: Markdown can be an application's runtime
 * content or prompts, and files like CODEOWNERS are configuration. So Crashpad never infers
 * documentation from a name or extension. A repository admin lists the paths that are
 * documentation in that repository, on the Crashpad service (never in the repository, so a
 * pull request can't turn on its own skip). A check is skipped only when:
 *
 *  - the repository has documentation paths configured;
 *  - every changed path, and the previous path of every renamed file, is inside them;
 *  - GitHub's list of changed files is complete and not empty.
 *
 * Anything else runs the full check.
 */

export interface ChangedFile {
  filename: string;
  previous_filename?: string;
}

export type Relevance = { relevant: true; reason: string } | { relevant: false; reason: string; files: string[] };

export const MAX_DOC_PATHS = 50;

/**
 * Validates owner-entered documentation paths. Each is an exact file (`README.md`) or a folder
 * ending in `/` (`docs/`), relative to the repository root. No wildcards, no `..`, nothing
 * that covers the whole repository, and nothing under `.github/workflows/`.
 */
export function normalizeDocPaths(input: unknown): { paths: string[] } | { error: string } {
  if (!Array.isArray(input)) return { error: "documentation paths must be a list" };
  const out = new Set<string>();
  for (const raw of input) {
    if (typeof raw !== "string") return { error: "each documentation path must be text" };
    const p = raw.trim();
    if (!p) continue;
    if (p.length > 200) return { error: `path too long: ${p.slice(0, 40)}…` };
    if (p.startsWith("/") || p.includes("\\") || /[*?[\]{}!]/.test(p)) return { error: `"${p}": use a path relative to the repository root, without wildcards` };
    const segs = p.replace(/\/$/, "").split("/");
    if (segs.some((s) => s === "" || s === "." || s === "..")) return { error: `"${p}": empty, "." and ".." segments aren't allowed` };
    if (/^\.github\/workflows(\/|$)/i.test(p)) return { error: `"${p}": workflow files are never documentation` };
    out.add(p);
  }
  if (out.size > MAX_DOC_PATHS) return { error: `at most ${MAX_DOC_PATHS} documentation paths` };
  return { paths: [...out].sort() };
}

/** Whether a changed path is inside the configured documentation paths (case-sensitive, as Git is). */
export function inDocPaths(path: string, docPaths: string[]): boolean {
  return docPaths.some((d) => (d.endsWith("/") ? path.startsWith(d) : path === d));
}

/** `complete` is false when GitHub's file list may be truncated. */
export function changeRelevance(files: ChangedFile[], complete: boolean, docPaths: string[] = []): Relevance {
  if (!docPaths.length) return { relevant: true, reason: "documentation skipping isn't turned on for this repository" };
  if (!complete) return { relevant: true, reason: "the list of changed files may be incomplete" };
  if (!files.length) return { relevant: true, reason: "no changed files were listed" };
  const paths = files.flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]));
  const other = paths.find((p) => !inDocPaths(p, docPaths));
  if (other !== undefined) return { relevant: true, reason: `${other} is outside the repository's documentation paths` };
  return { relevant: false, reason: "every changed file is inside the repository's documentation paths", files: [...new Set(paths)].sort() };
}

export const SKIPPED_TITLE = "No database-relevant changes; compatibility execution skipped.";

export function skippedSummary(files: string[], docPaths: string[], setBy?: string): string {
  const list = (xs: string[], n: number) => xs.slice(0, n).map((f) => `- \`${f}\``).join("\n") + (xs.length > n ? `\n- … and ${xs.length - n} more` : "");
  return [
    `**${SKIPPED_TITLE}**`,
    "",
    "Every file this pull request changes is inside the documentation paths configured for this repository, so Crashpad didn't build the databases, run the migrations, run queries, or start the application. **Nothing was verified:** this is not a compatibility result.",
    "",
    "Files changed:",
    list(files, 50),
    "",
    `Documentation paths (set on the Crashpad setup page${setBy ? ` by ${setBy}` : ""}; a pull request can't change them):`,
    list(docPaths, 20),
  ].join("\n");
}
