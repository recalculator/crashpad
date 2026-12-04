/**
 * Whether a pull request's changes can be left unchecked because they are clearly
 * documentation only. Deliberately narrow: Crashpad's checks cover migrations, schemas,
 * queries in source, dependencies, configuration, startup and the project's own commands,
 * and almost any other file can affect one of those. So only prose documentation counts,
 * and anything uncertain runs the checks:
 *
 *  - every changed path, and the previous path of every renamed file, must be documentation;
 *  - documentation is Markdown, reStructuredText or AsciiDoc files (not MDX, which is code),
 *    and a few conventional repository files (LICENSE, CHANGELOG, …), wherever they are;
 *  - an empty or incomplete file list (GitHub lists at most 3,000 files) is uncertain.
 *
 * Images and plain text aren't included: an application can serve or read them.
 */

export interface ChangedFile {
  filename: string;
  previous_filename?: string;
}

export type Relevance = { relevant: true; reason: string } | { relevant: false; reason: string; files: string[] };

const DOC_EXTENSIONS = /\.(md|markdown|rst|adoc)$/i;
const DOC_BASENAMES = /^(license|licence|copying|notice|authors|contributors|changelog|changes|code_of_conduct|security|codeowners)(\.(md|markdown|rst|adoc|txt))?$/i;

export function isDocumentation(path: string): boolean {
  const base = path.split("/").at(-1) ?? path;
  return DOC_EXTENSIONS.test(base) || DOC_BASENAMES.test(base);
}

/** `complete` is false when the file list may be truncated. */
export function changeRelevance(files: ChangedFile[], complete: boolean): Relevance {
  if (!complete) return { relevant: true, reason: "the list of changed files may be incomplete" };
  if (!files.length) return { relevant: true, reason: "no changed files were listed" };
  const paths = files.flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]));
  const other = paths.find((p) => !isDocumentation(p));
  if (other !== undefined) return { relevant: true, reason: `${other} may affect the database or the application` };
  return { relevant: false, reason: "every changed file is documentation", files: [...new Set(paths)].sort() };
}

export const SKIPPED_TITLE = "No database-relevant changes; compatibility execution skipped.";

export function skippedSummary(files: string[]): string {
  const shown = files.slice(0, 50).map((f) => `- \`${f}\``).join("\n");
  return [
    `**${SKIPPED_TITLE}**`,
    "",
    "Every file this pull request changes is documentation, so Crashpad didn't build the databases, run the migrations, run queries, or start the application. **Nothing was verified:** this is not a compatibility result.",
    "",
    "Files changed:",
    shown + (files.length > 50 ? `\n- … and ${files.length - 50} more` : ""),
    "",
    "Documentation means Markdown, reStructuredText or AsciiDoc files and conventional files such as LICENSE or CHANGELOG. A change to anything else, including MDX, images or plain text, runs the full check.",
  ].join("\n");
}
