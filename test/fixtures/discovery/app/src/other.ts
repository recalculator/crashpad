// Not database queries.
const searchIndex = { query: (s: string) => s.split(" ") };
export const hits = searchIndex.query("hello world");
export const DOC_EXAMPLE = "SELECT * FROM users WHERE id = 1";

export class Repo {
  constructor(private db: { query: (s: string) => Promise<unknown> }) {}
  all() {
    return this.db.query("SELECT id FROM invoices");
  }
}
