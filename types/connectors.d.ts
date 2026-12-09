// Helpers for writing data connector plugins (docs/data-connectors.md).
export declare function matchWhere(row: Record<string, unknown>, where: Record<string, unknown>): boolean;
export declare function applyQuery<T extends Record<string, unknown>>(rows: T[], query?: Record<string, unknown>): T[];
export declare function inferColumns(rows: Array<Record<string, unknown>>): Array<{ name: string; type: string; nullable: boolean }>;
