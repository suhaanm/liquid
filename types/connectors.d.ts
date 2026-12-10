// Helpers and the interface for data connector plugins (docs/data-connectors.md).

export type Where = Record<string, unknown>;
export interface OrderBy { column: string; dir: 'asc' | 'desc' }
export interface Aggregate { fn: 'count' | 'count_distinct' | 'sum' | 'avg' | 'min' | 'max'; column?: string }
/** The structured query Liquid hands a plugin's select(), already checked against the policy. */
export interface SelectQuery {
  table: string;
  columns: string[];
  where?: Where;
  orderBy?: OrderBy[];
  limit: number;
  offset?: number;
  groupBy?: string[];
  aggregates?: Record<string, Aggregate>;
  /** Set by the built-in drivers for Postgres schemas; plugins may ignore it. */
  schema?: string | null;
}
export interface ColumnInfo { name: string; type?: string; nullable?: boolean }
export interface TableInfo { name: string; columns: ColumnInfo[]; references?: Array<{ column: string; table: string; refColumn: string }>; rowEstimate?: number | null; view?: boolean }
export interface WriteOptions { dryRun: boolean; maxChanged: number }
export type Row = Record<string, unknown>;

/** What a plugin module's default export returns: (options, { log, root, readOnly, name }) => Connector. */
export interface Connector {
  tables(): Promise<TableInfo[]> | TableInfo[];
  select(query: SelectQuery, options: { timeoutMs: number }): Promise<{ rows: Row[] }>;
  /** Raw SQL (one SELECT, already checked) is enabled when dialect is set to one Liquid can parse. */
  dialect?: 'postgres' | 'mysql' | 'mariadb' | 'sqlite' | 'mssql' | 'snowflake' | 'bigquery' | 'redshift' | 'trino' | 'db2';
  sql?(text: string, params: unknown[], options: { maxRows: number; timeoutMs: number }): Promise<{ rows: Row[]; truncated?: boolean }>;
  insert?(table: string, rows: Row[], options: WriteOptions): Promise<{ count: number; rows?: Row[] }>;
  update?(table: string, where: Where, patch: Row, options: WriteOptions): Promise<{ count: number }>;
  delete?(table: string, where: Where, options: WriteOptions): Promise<{ count: number }>;
  close?(): Promise<void> | void;
}
export type ConnectorFactory = (options: Record<string, any>, env: { log: Pick<Console, 'log' | 'warn' | 'error'>; root: string | undefined; readOnly: boolean; name: string }) => Connector | Promise<Connector>;

/** A dialect for the compilers: a built-in name, or your own (missing fields fall back to the postgres form). */
export interface Dialect {
  quote?(name: string): string;
  placeholder?(n: number): string;
  limit?(sql: string, limit: number, offset: number, ordered: boolean): string;
  ilike?: boolean;
  booleans?: 'numbers';
  returning?: 'returning' | 'output' | null;
}
export type DialectName = 'postgres' | 'mysql' | 'mariadb' | 'sqlite' | 'mssql' | 'oracle';
export interface Compiled { text: string; params: unknown[] }

export declare function matchWhere(row: Record<string, unknown>, where: Record<string, unknown>): boolean;
export declare function applyQuery<T extends Record<string, unknown>>(rows: T[], query?: Partial<SelectQuery> | Record<string, unknown>): T[];
export declare function inferColumns(rows: Array<Record<string, unknown>>): Array<{ name: string; type: string; nullable: boolean }>;
export declare function compileSelect(dialect: DialectName | Dialect, query: SelectQuery): Compiled;
export declare function compileInsert(dialect: DialectName | Dialect, schema: string | null, table: string, rows: Row[], returning?: boolean): Compiled;
export declare function compileUpdate(dialect: DialectName | Dialect, schema: string | null, table: string, where: Where, patch: Row): Compiled;
export declare function compileDelete(dialect: DialectName | Dialect, schema: string | null, table: string, where: Where): Compiled;
/** The WHERE condition text (without "WHERE"); bind comes from binder(dialect). */
export declare function compileWhere(dialect: DialectName | Dialect, where: Where | null | undefined, check: (column: string) => string, bind: (value: unknown) => string): string;
export declare function binder(dialect: DialectName | Dialect): { params: unknown[]; bind: (value: unknown) => string };
export declare function quoteIdent(dialect: DialectName | Dialect, name: string): string;
export declare function dialectOf(dialect: DialectName | Dialect): Required<Pick<Dialect, 'quote' | 'placeholder' | 'limit'>> & Dialect;
