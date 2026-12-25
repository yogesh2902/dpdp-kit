// Read a schema from plain SQL: `CREATE TABLE` and `ALTER TABLE` statements, as in a Supabase
// project's migrations, a schema dump (`pg_dump --schema-only`) or hand-written `.sql` files.
// It reads the statements that shape tables and skips everything else (functions, policies,
// triggers, `do $$ … $$` blocks, grants, inserts), so a whole migrations folder can be read as is.
// It parses, never runs, the SQL.
import type { Schema, SchemaColumn, SchemaReference, SchemaTable } from "./schema-check.js";

type Token =
  /** An identifier, keyword or number. Bare words are lowercased, as Postgres folds them. */
  | { t: "id"; v: string; quoted: boolean }
  /** A string literal, or a dollar-quoted body (`$$ … $$`). */
  | { t: "str"; v: string }
  /** Punctuation or an operator. */
  | { t: "p"; v: string };

const WORD_START = /[A-Za-z_\u0080-￿]/;
const WORD = /[A-Za-z0-9_$\u0080-￿]+/y;
const NUMBER = /[0-9][0-9A-Za-z_.]*/y;
const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/y;

/** A psql meta-command (`\set`, `\echo`, `\ir file`): from its backslash to the end of the line. */
export interface MetaCommand {
  /** Where it starts, at the backslash, and ends, before the newline. */
  start: number;
  end: number;
  /** The command and its arguments, without the backslash: `ir ../docs/schema.sql`. */
  text: string;
}

/** The psql meta-commands in a script, outside strings, `$$` bodies and comments. */
export function metaCommands(sql: string): MetaCommand[] {
  const meta: MetaCommand[] = [];
  lex(sql, meta);
  return meta;
}

/** Split SQL into statements of tokens, dropping comments. Semicolons inside strings and `$$` bodies don't split. */
function statements(sql: string): Token[][] {
  return lex(sql, []);
}

/**
 * Split SQL into statements of tokens, dropping comments and psql meta-commands (collected in
 * `meta`). A meta-command ends the statement before it, as psql's `\g` would; it runs to the end of
 * its line.
 */
function lex(sql: string, meta: MetaCommand[]): Token[][] {
  const out: Token[][] = [];
  let current: Token[] = [];
  const n = sql.length;
  let i = 0;
  const match = (re: RegExp) => {
    re.lastIndex = i;
    return re.exec(sql)?.[0];
  };
  /** A quoted run from `i` (at the opening quote) to its closing quote; a doubled quote is one quote. */
  const quoted = (quote: string, backslash: boolean) => {
    let value = "";
    for (i++; i < n; i++) {
      const ch = sql[i]!;
      if (backslash && ch === "\\") value += sql[++i] ?? "";
      else if (ch === quote && sql[i + 1] === quote) value += sql[++i];
      else if (ch === quote) {
        i++;
        return value;
      } else value += ch;
    }
    return value;
  };
  while (i < n) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (/\s/.test(ch)) i++;
    else if (ch === "-" && next === "-") {
      const end = sql.indexOf("\n", i);
      i = end < 0 ? n : end + 1;
    } else if (ch === "/" && next === "*") {
      // Postgres block comments nest.
      let depth = 0;
      while (i < n) {
        if (sql[i] === "/" && sql[i + 1] === "*") (depth++, (i += 2));
        else if (sql[i] === "*" && sql[i + 1] === "/") {
          i += 2;
          if (--depth === 0) break;
        } else i++;
      }
    } else if (ch === "'") current.push({ t: "str", v: quoted("'", false) });
    else if ((ch === "E" || ch === "e") && next === "'") {
      i++;
      current.push({ t: "str", v: quoted("'", true) });
    } else if (ch === '"' || ch === "`") current.push({ t: "id", v: quoted(ch, false), quoted: true });
    else if (ch === "$" && match(DOLLAR_TAG)) {
      const tag = match(DOLLAR_TAG)!;
      const end = sql.indexOf(tag, i + tag.length);
      current.push({ t: "str", v: sql.slice(i + tag.length, end < 0 ? n : end) });
      i = end < 0 ? n : end + tag.length;
    } else if (WORD_START.test(ch)) {
      const word = match(WORD)!;
      current.push({ t: "id", v: word.toLowerCase(), quoted: false });
      i += word.length;
    } else if (/[0-9]/.test(ch)) {
      const num = match(NUMBER)!;
      current.push({ t: "id", v: num, quoted: false });
      i += num.length;
    } else if (ch === "\\") {
      const end = sql.indexOf("\n", i);
      meta.push({ start: i, end: end < 0 ? n : end, text: sql.slice(i + 1, end < 0 ? n : end).trim() });
      if (current.length > 0) out.push(current);
      current = [];
      i = end < 0 ? n : end;
    } else if (ch === ";") {
      if (current.length > 0) out.push(current);
      current = [];
      i++;
    } else if (ch === ":" && next === ":") {
      current.push({ t: "p", v: "::" });
      i += 2;
    } else {
      current.push({ t: "p", v: ch });
      i++;
    }
  }
  if (current.length > 0) out.push(current);
  return out;
}

/** A read position in one statement's tokens. */
class Cursor {
  i = 0;
  constructor(readonly tokens: readonly Token[]) {}
  get done() {
    return this.i >= this.tokens.length;
  }
  /** The bare word at offset `o`, if there is one: keywords are never quoted. */
  word(o = 0): string | undefined {
    const t = this.tokens[this.i + o];
    return t?.t === "id" && !t.quoted ? t.v : undefined;
  }
  punct(v: string, o = 0): boolean {
    const t = this.tokens[this.i + o];
    return t?.t === "p" && t.v === v;
  }
  /** Consume these keywords if they come next, in order. */
  accept(...words: string[]): boolean {
    if (!words.every((w, o) => this.word(o) === w)) return false;
    this.i += words.length;
    return true;
  }
  /** An identifier, bare or quoted. */
  name(): string | undefined {
    const t = this.tokens[this.i];
    if (t?.t !== "id") return undefined;
    this.i++;
    return t.v;
  }
  /** `a`, `a.b` or `a.b.c`, as its parts. */
  qualified(): string[] {
    const parts: string[] = [];
    const first = this.name();
    if (first === undefined) return parts;
    parts.push(first);
    while (this.punct(".") && this.tokens[this.i + 1]?.t === "id") {
      this.i++;
      parts.push(this.name()!);
    }
    return parts;
  }
  /** Skip one token, or a whole parenthesised group. */
  skip() {
    if (!this.punct("(")) {
      this.i++;
      return;
    }
    for (let depth = 0; !this.done; ) {
      if (this.punct("(")) depth++;
      else if (this.punct(")")) depth--;
      this.i++;
      if (depth === 0) return;
    }
  }
  /** The comma-separated items of the group starting here, each as its own tokens. Moves past the group. */
  items(): Token[][] {
    const out: Token[][] = [];
    let item: Token[] = [];
    let depth = 0;
    for (this.i++; !this.done; this.i++) {
      const t = this.tokens[this.i]!;
      if (t.t === "p" && t.v === "(") depth++;
      else if (t.t === "p" && t.v === ")" && depth-- === 0) {
        this.i++;
        break;
      } else if (t.t === "p" && t.v === "," && depth === 0) {
        out.push(item);
        item = [];
        continue;
      }
      item.push(t);
    }
    if (item.length > 0) out.push(item);
    return out;
  }
  /** The names in a group: `(user_id, org_id)`. */
  names(): string[] {
    return this.items().flatMap((item) => (item[0]?.t === "id" ? [item[0].v] : []));
  }
  /** The rest of the statement, split at top-level commas. */
  rest(): Token[][] {
    const out: Token[][] = [];
    let item: Token[] = [];
    let depth = 0;
    for (; !this.done; this.i++) {
      const t = this.tokens[this.i]!;
      if (t.t === "p" && t.v === "(") depth++;
      else if (t.t === "p" && t.v === ")") depth--;
      else if (t.t === "p" && t.v === "," && depth === 0) {
        out.push(item);
        item = [];
        continue;
      }
      item.push(t);
    }
    if (item.length > 0) out.push(item);
    return out;
  }
}

/** Words that end a column's type and start one of its constraints. */
const COLUMN_CONSTRAINTS = new Set([
  "constraint",
  "not",
  "null",
  "default",
  "primary",
  "unique",
  "references",
  "check",
  "generated",
  "collate",
  "auto_increment",
  "autoincrement",
  "comment",
  "using",
]);

const SERIAL = new Set(["smallserial", "serial", "bigserial", "serial2", "serial4", "serial8"]);
const STRING_TYPES = new Set([
  "text",
  "varchar",
  "character varying",
  "char",
  "character",
  "bpchar",
  "citext",
  "nvarchar",
  "nchar",
  "tinytext",
  "mediumtext",
  "longtext",
  "clob",
]);
const NUMBER_TYPES = new Set([
  "smallint",
  "integer",
  "int",
  "int2",
  "int4",
  "int8",
  "bigint",
  "tinyint",
  "mediumint",
  "numeric",
  "decimal",
  "real",
  "double precision",
  "double",
  "float",
  "float4",
  "float8",
  ...SERIAL,
]);
const BOOLEAN_TYPES = new Set(["boolean", "bool"]);

/** The kind of value a SQL type holds, for checking `erase` settings. Unknown types (dates, uuid, enums) are `"other"`. */
function kindOf(sqlType: string): NonNullable<SchemaColumn["type"]> {
  if (sqlType.endsWith("]")) return "other";
  // `supabase db dump` quotes type names: "text", "uuid".
  const words = sqlType.replace(/\(.*$/, "").replace(/"/g, "").toLowerCase().split(/\s+/);
  const two = words.slice(0, 2).join(" ");
  const one = words[0]!.replace(/^pg_catalog\./, "");
  for (const [set, kind] of [
    [STRING_TYPES, "string"],
    [NUMBER_TYPES, "number"],
    [BOOLEAN_TYPES, "boolean"],
  ] as const) {
    if (set.has(two) || set.has(one)) return kind;
  }
  return "other";
}

/** Read a type, as written, up to the first word that isn't part of it. */
function readType(c: Cursor, stop: ReadonlySet<string>): string {
  let text = "";
  while (!c.done) {
    const word = c.word();
    if (word !== undefined && stop.has(word)) break;
    const t = c.tokens[c.i]!;
    if (t.t === "p" && t.v === "(") {
      const start = c.i;
      c.skip();
      text += c.tokens
        .slice(start, c.i)
        .map((x) => (x.t === "str" ? `'${x.v}'` : x.v))
        .join("");
      continue;
    }
    if (t.t === "id") text += (text && !text.endsWith(".") ? " " : "") + (t.quoted ? `"${t.v}"` : t.v);
    else if (t.t === "p" && (t.v === "[" || t.v === "]" || t.v === ".")) text += t.v;
    else break;
    c.i++;
  }
  return text;
}

/** Skip an expression (a `DEFAULT` value), up to the next column constraint. */
function skipExpression(c: Cursor) {
  if (c.done) return;
  c.skip();
  while (!c.done) {
    const word = c.word();
    if (word !== undefined && COLUMN_CONSTRAINTS.has(word) && word !== "comment" && word !== "using") return;
    c.skip();
  }
}

const ACTIONS: Record<string, NonNullable<SchemaReference["onDelete"]>> = {
  cascade: "cascade",
  restrict: "restrict",
  "set null": "set null",
  "set default": "set default",
  "no action": "no action",
};

/** `REFERENCES table [(columns)] [MATCH …] [ON DELETE action] [ON UPDATE action] [DEFERRABLE …]`, after `REFERENCES`. */
function readReference(c: Cursor, columns: string[]): SchemaReference {
  const table = tableName(c.qualified());
  const targetColumns = c.punct("(") ? c.names() : [];
  let onDelete: SchemaReference["onDelete"];
  for (;;) {
    if (c.accept("match")) c.i++;
    else if (c.accept("on", "delete") || c.accept("on", "update")) {
      const isDelete = c.word(-1) === "delete";
      const two = `${c.word() ?? ""} ${c.word(1) ?? ""}`;
      const action = ACTIONS[two] ?? ACTIONS[c.word() ?? ""];
      c.i += ACTIONS[two] ? 2 : 1;
      if (c.punct("(")) c.skip(); // SET NULL (column), Postgres 15
      if (isDelete && action) onDelete = action;
    } else if (c.accept("not", "deferrable") || c.accept("deferrable") || c.accept("initially", "deferred") || c.accept("initially", "immediate")) continue;
    else break;
  }
  return { columns, table, ...(targetColumns.length > 0 ? { targetColumns } : {}), ...(onDelete ? { onDelete } : {}) };
}

/** `public.profiles` and `profiles` are `profiles`; tables in other schemas keep theirs: `billing.invoices`. */
function tableName(parts: readonly string[]): string {
  const [schema, name] = parts.length >= 2 ? parts.slice(-2) : [undefined, parts[0] ?? ""];
  return schema === undefined || schema === "public" ? name! : `${schema}.${name}`;
}

interface Ref {
  ref: SchemaReference;
  /** The constraint's name, given or as Postgres names it, so `DROP CONSTRAINT` can remove it. */
  name: string;
}

interface Table {
  name: string;
  columns: SchemaColumn[];
  refs: Ref[];
}

const bare = (name: string) => name.slice(name.lastIndexOf(".") + 1);
const fkeyName = (table: string, columns: readonly string[]) => `${bare(table)}_${columns.join("_")}_fkey`;

/** A column definition: `name type [constraints…]`. Returns the column and any reference it makes. */
function readColumn(c: Cursor, table: string): { column: SchemaColumn; refs: Ref[] } | undefined {
  const name = c.name();
  if (name === undefined) return undefined;
  const sqlType = readType(c, COLUMN_CONSTRAINTS);
  const column: SchemaColumn = { name, notNull: false, type: kindOf(sqlType), ...(sqlType ? { sqlType } : {}) };
  if (SERIAL.has(sqlType.toLowerCase())) column.notNull = true;
  const refs: Ref[] = [];
  let constraint: string | undefined;
  while (!c.done) {
    if (c.accept("constraint")) {
      constraint = c.name();
      continue;
    }
    if (c.accept("not", "null")) column.notNull = true;
    else if (c.accept("null")) column.notNull = false;
    else if (c.accept("primary", "key")) {
      column.notNull = true;
      column.primaryKey = true;
    }
    else if (c.accept("default")) skipExpression(c);
    else if (c.accept("references")) refs.push({ ref: readReference(c, [name]), name: constraint ?? fkeyName(table, [name]) });
    else if (c.accept("check")) c.skip();
    else if (c.accept("generated")) {
      c.accept("always") || c.accept("by", "default");
      if (c.accept("as", "identity")) column.notNull = true;
      else c.accept("as");
      if (c.punct("(")) c.skip();
    } else if (c.accept("collate")) c.qualified();
    else c.skip();
    constraint = undefined;
  }
  return { column, refs };
}

const INDEX_WORDS = new Set(["index", "key", "fulltext", "spatial"]);

/**
 * A table constraint (`PRIMARY KEY (…)`, `FOREIGN KEY (…) REFERENCES …`, `UNIQUE`, `CHECK`…), or
 * false if the item is a column. Applies what matters to the table.
 */
function readTableConstraint(c: Cursor, table: Table): boolean {
  const start = c.i;
  const constraint = c.accept("constraint") ? c.name() : undefined;
  if (c.accept("primary", "key")) {
    const columns = c.punct("(") ? c.names() : [];
    for (const col of table.columns) {
      if (!columns.includes(col.name)) continue;
      col.notNull = true;
      col.primaryKey = true;
    }
    return true;
  }
  if (c.accept("foreign", "key")) {
    const columns = c.punct("(") ? c.names() : [];
    if (c.accept("references")) table.refs.push({ ref: readReference(c, columns), name: constraint ?? fkeyName(table.name, columns) });
    return true;
  }
  const word = c.word();
  if (word === "unique" || word === "check" || word === "exclude" || word === "like") return true;
  // MySQL's inline indexes: KEY (col), KEY `name` (col). A column named key is `key text`.
  const t1 = c.tokens[c.i + 1];
  if (word !== undefined && INDEX_WORDS.has(word) && (c.punct("(", 1) || (t1?.t === "id" && t1.quoted && c.punct("(", 2)))) return true;
  if (constraint !== undefined) return true; // a constraint kind we don't read
  c.i = start;
  return false;
}

/**
 * Read a schema from SQL: `CREATE TABLE` (with `IF NOT EXISTS`, schema-qualified names, column and
 * table constraints) and the `ALTER TABLE` changes that follow it (`ADD COLUMN [IF NOT EXISTS]`,
 * `DROP COLUMN`, `RENAME`, `ALTER COLUMN … SET / DROP NOT NULL` and `TYPE`, `ADD` and
 * `DROP CONSTRAINT`), and `DROP TABLE`, applied in order. Every other statement is skipped.
 *
 * Tables in `public` (or with no schema) are named without it, `profiles`; others keep theirs,
 * `billing.invoices`. A reference to a table outside the SQL, such as Supabase's `auth.users`,
 * keeps its name too. `schemas` lists the database schemas the SQL defines (`public` always), so
 * `checkSchema()` leaves tables in other schemas, such as `auth` and `storage`, unchecked. Bare names are lowercased, as Postgres does; quoted names keep their case.
 *
 * Pass the files of a migrations folder joined in the order they run.
 */
export function sqlSchema(sql: string): Schema {
  const tables = new Map<string, Table>();
  const schemas = new Set(["public"]);
  let storage = false;
  /** The tables each function deletes from, as last defined. */
  const functionDeletes = new Map<string, string[]>();
  for (const tokens of statements(sql)) {
    storage ||= tokens.some((_, i) => isStorageTable(tokens, i));
    readFunction(new Cursor(tokens), functionDeletes);
    const c = new Cursor(tokens);
    if (c.accept("create", "schema")) {
      c.accept("if", "not", "exists");
      const name = c.name();
      if (name !== undefined) schemas.add(name);
    } else if (c.accept("create")) createTable(c, tables);
    else if (c.accept("alter", "table")) alterTable(c, tables);
    else if (c.accept("drop", "table")) {
      c.accept("if", "exists");
      for (const item of c.rest()) tables.delete(tableName(new Cursor(item).qualified()));
    }
  }
  for (const t of tables.keys()) if (t.includes(".")) schemas.add(t.slice(0, t.indexOf(".")));
  return {
    tables: [...tables.values()].map(
      (t): SchemaTable => ({ name: t.name, columns: t.columns, ...(t.refs.length > 0 ? { references: t.refs.map((r) => r.ref) } : {}) }),
    ),
    schemas: [...schemas],
    ...(storage || [...functionDeletes.values()].some((d) => d.some(inStorage))
      ? { supabaseStorage: { sqlDeletes: [...functionDeletes].filter(([, d]) => d.some(inStorage)).map(([name, d]) => ({ function: name, tables: d })) } }
      : {}),
  };
}

const inStorage = (table: string) => table === "storage.objects" || table === "storage.buckets";

/** Whether the tokens at `i` name one of Supabase Storage's tables: `storage.objects`. */
function isStorageTable(tokens: readonly Token[], i: number): boolean {
  const [a, dot, b] = [tokens[i], tokens[i + 1], tokens[i + 2]];
  return a?.t === "id" && a.v === "storage" && dot?.t === "p" && dot.v === "." && b?.t === "id" && (b.v === "objects" || b.v === "buckets");
}

/** Note which tables a function's body deletes from. The last definition counts, and a dropped one doesn't. */
function readFunction(c: Cursor, found: Map<string, string[]>) {
  if (c.accept("drop", "function")) {
    c.accept("if", "exists");
    found.delete(tableName(c.qualified()));
    return;
  }
  if (!c.accept("create")) return;
  c.accept("or", "replace");
  if (!c.accept("function") && !c.accept("procedure")) return;
  const name = tableName(c.qualified());
  const deletes = new Set<string>();
  // Its body is the longest string: the others are options such as LANGUAGE 'plpgsql'.
  const [body] = c.tokens.filter((t) => t.t === "str").sort((a, b) => b.v.length - a.v.length);
  for (const tokens of body ? statements(body.v) : []) {
    for (let i = 0; i + 2 < tokens.length; i++) {
      const [del, from] = [tokens[i]!, tokens[i + 1]!];
      if (del.t !== "id" || del.v !== "delete" || from.t !== "id" || from.v !== "from") continue;
      const at = new Cursor(tokens.slice(i + 2));
      at.accept("only");
      deletes.add(tableName(at.qualified()));
    }
  }
  if (deletes.size > 0) found.set(name, [...deletes]);
  else found.delete(name);
}

function createTable(c: Cursor, tables: Map<string, Table>) {
  c.accept("or", "replace");
  if (c.accept("global") || c.accept("local") || c.accept("temporary") || c.accept("temp")) return; // gone at the end of the session
  c.accept("unlogged");
  if (!c.accept("table")) return; // a view, function, policy, index…
  const exists = c.accept("if", "not", "exists");
  const name = tableName(c.qualified());
  if (!name || !c.punct("(")) return; // CREATE TABLE … AS, PARTITION OF, OF type
  if (exists && tables.has(name)) return;
  const table: Table = { name, columns: [], refs: [] };
  for (const item of c.items()) {
    const ic = new Cursor(item);
    if (readTableConstraint(ic, table)) continue;
    const read = readColumn(ic, name);
    if (!read || table.columns.some((col) => col.name === read.column.name)) continue;
    table.columns.push(read.column);
    table.refs.push(...read.refs);
  }
  tables.set(name, table);
}

function alterTable(c: Cursor, tables: Map<string, Table>) {
  c.accept("if", "exists");
  c.accept("only");
  const name = tableName(c.qualified());
  if (c.punct("*")) c.i++;
  const table = tables.get(name);
  if (!table) return; // a table the SQL doesn't create, e.g. auth.users
  for (const action of c.rest()) {
    const a = new Cursor(action);
    if (a.accept("add")) {
      if (readTableConstraint(a, table)) continue;
      a.accept("column");
      const ifNotExists = a.accept("if", "not", "exists");
      const read = readColumn(a, table.name);
      if (!read) continue;
      const at = table.columns.findIndex((col) => col.name === read.column.name);
      if (at >= 0 && ifNotExists) continue;
      if (at >= 0) table.columns[at] = read.column;
      else table.columns.push(read.column);
      table.refs.push(...read.refs);
    } else if (a.accept("drop")) {
      if (a.accept("constraint")) {
        a.accept("if", "exists");
        const constraint = a.name();
        table.refs = table.refs.filter((r) => r.name !== constraint);
        continue;
      }
      a.accept("column");
      a.accept("if", "exists");
      const column = a.name();
      table.columns = table.columns.filter((col) => col.name !== column);
      table.refs = table.refs.filter((r) => !r.ref.columns.includes(column ?? ""));
    } else if (a.accept("rename")) {
      if (a.accept("to")) {
        const to = tableName([...(name.includes(".") ? [name.slice(0, name.indexOf("."))] : []), ...a.qualified().slice(-1)]);
        renameTable(tables, name, to);
        return;
      }
      if (a.accept("constraint")) {
        const from = a.name();
        a.accept("to");
        const to = a.name();
        for (const r of table.refs) if (r.name === from && to !== undefined) r.name = to;
        continue;
      }
      a.accept("column");
      const from = a.name();
      a.accept("to");
      const to = a.name();
      if (from === undefined || to === undefined) continue;
      for (const col of table.columns) if (col.name === from) col.name = to;
      for (const r of table.refs) r.ref = { ...r.ref, columns: r.ref.columns.map((x) => (x === from ? to : x)) };
      // Foreign keys that point at the column follow it.
      for (const t of tables.values()) {
        for (const r of t.refs) {
          if (r.ref.table === table.name && r.ref.targetColumns) r.ref = { ...r.ref, targetColumns: r.ref.targetColumns.map((x) => (x === from ? to : x)) };
        }
      }
    } else if (a.accept("alter")) {
      a.accept("column");
      const column = table.columns.find((col) => col.name === a.tokens[a.i]?.v);
      a.i++;
      if (!column) continue;
      if (a.accept("set", "not", "null")) column.notNull = true;
      else if (a.accept("drop", "not", "null")) column.notNull = false;
      else if (a.accept("set", "data", "type") || a.accept("type")) {
        const sqlType = readType(a, COLUMN_CONSTRAINTS);
        column.type = kindOf(sqlType);
        column.sqlType = sqlType;
      } else if (a.accept("add", "generated")) column.notNull = true;
    }
  }
}

function renameTable(tables: Map<string, Table>, from: string, to: string) {
  const table = tables.get(from);
  if (!table) return;
  // Keep the table where it was in the order.
  const entries = [...tables.entries()].map(([name, t]): [string, Table] => (name === from ? [to, t] : [name, t]));
  tables.clear();
  for (const [name, t] of entries) tables.set(name, t);
  table.name = to;
  // Postgres moves foreign keys that point at the table along with it.
  for (const t of tables.values()) for (const r of t.refs) if (r.ref.table === from) r.ref = { ...r.ref, table: to };
}
