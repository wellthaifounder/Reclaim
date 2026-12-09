// In-memory stand-in for the slice of supabase-js the MCP tools use. Tests only.
//
// Deliberately has NO row-level security: every table is visible to every
// query. That makes the auth-scoping tests meaningful — if a tool forgot its
// explicit user_id filter, another user's rows would come back here and the
// test would fail, instead of a real RLS policy quietly covering for it.

// deno-lint-ignore-file no-explicit-any
type Row = Record<string, any>;

export interface SelectLog {
  table: string;
  columns: string;
}

type Pred = (r: Row) => boolean;

function like(pattern: string): RegExp {
  const body = pattern
    .split("%")
    .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${body}$`, "i");
}

function cmp(a: any, b: any): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Parses the small PostgREST `or` grammar the tools emit. */
function parseOr(expr: string): Pred {
  const parts = splitTop(expr);
  const preds = parts.map(parseTerm);
  return (r) => preds.some((p) => p(r));
}

function splitTop(expr: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of expr) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function parseTerm(term: string): Pred {
  if (term.startsWith("and(") && term.endsWith(")")) {
    const preds = splitTop(term.slice(4, -1)).map(parseTerm);
    return (r) => preds.every((p) => p(r));
  }
  const [col, op, ...rest] = term.split(".");
  const raw = rest.join(".");
  const val = raw === "true" ? true : raw === "false" ? false : raw;
  switch (op) {
    case "eq":
      return (r) => r[col] === val;
    case "lt":
      return (r) => r[col] < val;
    case "gt":
      return (r) => r[col] > val;
    default:
      throw new Error(`fakeDb: unsupported or-operator ${op}`);
  }
}

class Query {
  private preds: Pred[] = [];
  private orders: { col: string; asc: boolean }[] = [];
  private lim: number | null = null;
  private from_ = 0;
  private columns = "*";
  private single = false;

  constructor(
    private rows: Row[],
    private table: string,
    private log: SelectLog[],
  ) {}

  select(columns: string) {
    this.columns = columns;
    this.log.push({ table: this.table, columns });
    return this;
  }
  eq(col: string, v: any) {
    this.preds.push((r) => r[col] === v);
    return this;
  }
  gte(col: string, v: any) {
    this.preds.push((r) => r[col] >= v);
    return this;
  }
  lte(col: string, v: any) {
    this.preds.push((r) => r[col] <= v);
    return this;
  }
  ilike(col: string, pattern: string) {
    const re = like(pattern);
    this.preds.push((r) => typeof r[col] === "string" && re.test(r[col]));
    return this;
  }
  in(col: string, vs: any[]) {
    this.preds.push((r) => vs.includes(r[col]));
    return this;
  }
  or(expr: string) {
    this.preds.push(parseOr(expr));
    return this;
  }
  order(col: string, opts?: { ascending?: boolean }) {
    this.orders.push({ col, asc: opts?.ascending ?? true });
    return this;
  }
  limit(n: number) {
    this.lim = n;
    return this;
  }
  range(from: number, to: number) {
    this.from_ = from;
    this.lim = to - from + 1;
    return this;
  }
  /** Appends rows to the table. Writes are logged for assertions. */
  insert(values: Row | Row[]) {
    const list = Array.isArray(values) ? values : [values];
    this.rows.push(...list);
    this.log.push({ table: this.table, columns: "INSERT" });
    return Promise.resolve({ data: null, error: null });
  }
  maybeSingle() {
    this.single = true;
    return this;
  }

  private run(): { data: any; error: null } {
    let out = this.rows.filter((r) => this.preds.every((p) => p(r)));
    if (this.orders.length) {
      out = [...out].sort((a, b) => {
        for (const o of this.orders) {
          const c = cmp(a[o.col], b[o.col]);
          if (c !== 0) return o.asc ? c : -c;
        }
        return 0;
      });
    }
    out = out.slice(
      this.from_,
      this.lim === null ? undefined : this.from_ + this.lim,
    );
    // Project to the selected columns, like PostgREST does.
    if (this.columns !== "*") {
      const cols = this.columns.split(",").map((c) => c.trim());
      out = out.map((r) =>
        Object.fromEntries(cols.map((c) => [c, r[c] ?? null])),
      );
    }
    if (this.single) return { data: out[0] ?? null, error: null };
    return { data: out, error: null };
  }

  then<T>(resolve: (v: { data: any; error: null }) => T) {
    return Promise.resolve(this.run()).then(resolve);
  }
}

export interface RpcCall {
  fn: string;
  args: any;
}

export class FakeDb {
  selects: SelectLog[] = [];
  rpcCalls: RpcCall[] = [];
  rpcHandlers: Record<string, (args: any) => any> = {};

  constructor(public tables: Record<string, Row[]>) {}

  from(table: string) {
    return new Query(this.tables[table] ?? [], table, this.selects);
  }

  uploads: {
    bucket: string;
    path: string;
    bytes: number;
    contentType: string;
  }[] = [];

  storage = {
    from: (bucket: string) => ({
      upload: (
        path: string,
        body: Uint8Array,
        opts: { contentType: string },
      ) => {
        this.uploads.push({
          bucket,
          path,
          bytes: body.length,
          contentType: opts.contentType,
        });
        return Promise.resolve({ error: null });
      },
    }),
  };

  /**
   * A handler returns the function's data, or throws `{ message, code }` to
   * stand in for a Postgres error (the way PostgREST reports a RAISE).
   */
  rpc(fn: string, args: any) {
    this.rpcCalls.push({ fn, args });
    const h = this.rpcHandlers[fn];
    if (!h) return Promise.resolve({ data: null, error: { code: "PGRST202" } });
    try {
      return Promise.resolve({ data: h(args), error: null });
    } catch (error) {
      return Promise.resolve({ data: null, error });
    }
  }
}
