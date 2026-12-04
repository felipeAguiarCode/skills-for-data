export type Dialect = 'postgresql' | 'mysql' | 'sqlite' | 'sqlserver';
export type SchemaMode = 'snapshot' | 'migrations';
export type Issue = {
  code: string;
  severity: 'error' | 'warning' | 'info';
  message: string;
  file?: string;
  line?: number;
  statement?: number;
};

export type SqlToken = {
  kind: 'word' | 'identifier' | 'string' | 'number' | 'symbol' | 'parameter' | 'comment';
  text: string;
  value: string;
  start: number;
  end: number;
  line: number;
  column: number;
  depth: number;
};
export type LexResult = { tokens: SqlToken[]; issues: Issue[] };
export type SqlStatement = { tokens: SqlToken[]; start: number; end: number; startLine: number; endLine: number };
export type SourceRange = { file: string; startLine: number; endLine: number };
export type CatalogColumn = { name: string; quoted: boolean; dataType: string; nullable: boolean | null; primaryKey: boolean; source: SourceRange };
export type CatalogForeignKey = { columns: string[]; target: string[]; targetColumns: string[]; source: SourceRange };
export type CatalogObject = {
  kind: 'table' | 'view' | 'index' | 'sequence' | 'type' | 'routine' | 'schema';
  operation: 'create' | 'alter' | 'drop';
  name: string[];
  quoted: boolean[];
  source: SourceRange;
  columns: CatalogColumn[];
  references: CatalogForeignKey[];
  complete: boolean;
};
export type SchemaCatalog = {
  version: 1;
  kind: 'sql-schema-index';
  root: string;
  dialect: Dialect | null;
  mode: SchemaMode;
  fileOrder: 'lexical-inventory' | 'explicit';
  files: Array<{ path: string; sha256: string; bytes: number; lines: number }>;
  objects: CatalogObject[];
  issues: Issue[];
  coverage: { authoritative: false; requiresManualReview: true; reason: string };
};

export type QueryParameter = {
  name?: string;
  position?: number;
  sqlType: string;
  required: boolean;
  nullable: boolean;
  description: string;
  example?: string | number | boolean | null;
};
export type ParameterManifest = {
  version: 1;
  dialect: Dialect;
  style: 'positional' | 'named';
  parameters: QueryParameter[];
};
export type QueryReview = {
  version: 1;
  kind: 'sql-query-review';
  dialect: Dialect;
  sqlSha256: string;
  status: 'blocked' | 'review_required';
  notExecuted: true;
  method: 'offline-lexical';
  errors: number;
  warnings: number;
  issues: Issue[];
  statements: Array<{ ordinal: number; kind: string; startLine: number; endLine: number; mutates: boolean; hasWhere?: boolean }>;
  parameters: Array<{ placeholder: string; occurrences: number }>;
  limitations: string[];
};
