import type { Column, Dialect, Project, ReferenceAction, Relation, Table, TableIndex, Template, ValidationIssue } from './schema-types';

export const COLUMN_TYPES = ['UUID', 'VARCHAR', 'CHAR', 'TEXT', 'INTEGER', 'SMALLINT', 'BIGINT', 'DECIMAL', 'REAL', 'DOUBLE', 'BOOLEAN', 'DATE', 'TIME', 'TIMESTAMP', 'TIMESTAMPTZ', 'JSON', 'BLOB'];
export const TABLE_COLORS = ['#ed9365', '#a99bea', '#68b8d0', '#84b991', '#ddb868', '#d58db9', '#8ba6dc', '#a1aaa5'];

const TYPE_ALIASES: Record<string, string> = { INT: 'INTEGER', INT4: 'INTEGER', INT8: 'BIGINT', NUMERIC: 'DECIMAL', DATETIME: 'TIMESTAMP', JSONB: 'JSON', FLOAT: 'REAL', 'DOUBLE PRECISION': 'DOUBLE', BYTEA: 'BLOB', BOOL: 'BOOLEAN' };
const REFERENCE_ACTIONS: ReferenceAction[] = ['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL'];
const DIALECT_NAMES: Record<Dialect, string> = { postgresql: 'PostgreSQL', mysql: 'MySQL 8.0.13+', sqlite: 'SQLite 3' };
const INTEGER_TYPES = new Set(['INTEGER', 'SMALLINT', 'BIGINT']);
const NUMBER_TYPES = new Set([...INTEGER_TYPES, 'DECIMAL', 'REAL', 'DOUBLE']);
const TIME_TYPES = new Set(['DATE', 'TIME', 'TIMESTAMP', 'TIMESTAMPTZ']);
const MAX_TABLES = 120;
const MAX_COLUMNS = 160;
const MAX_RELATIONS = 600;

export function createId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `id_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 11)}`;
}

export function createColumn(name = 'new_column', overrides: Partial<Column> = {}): Column {
  const isId = name === 'id';
  return { id: createId(), name, type: isId ? 'UUID' : 'VARCHAR', length: isId ? '' : '255', primaryKey: isId, unique: false, nullable: false, autoIncrement: false, defaultValue: isId ? 'gen_random_uuid()' : '', comment: '', ...overrides };
}

export function createTable(name = 'new_table', x = 100, y = 100): Table {
  return { id: createId(), name, comment: '', color: TABLE_COLORS[0], x, y, columns: [createColumn('id'), createColumn('created_at', { type: 'TIMESTAMP', length: '', defaultValue: 'CURRENT_TIMESTAMP' })], indexes: [] };
}

const getType = (column: Column): string => TYPE_ALIASES[column.type.trim().toUpperCase()] ?? column.type.trim().toUpperCase();
const getPrimaryColumns = (table: Table): Column[] => table.columns.filter(column => column.primaryKey);
const getLowerName = (name: string): string => name.trim().toLocaleLowerCase('en-US');
const getColumn = (table: Table, id: string): Column | undefined => table.columns.find(column => column.id === id);

function getUniqueColumn(table: Table, column: Column): boolean {
  return column.unique || (column.primaryKey && getPrimaryColumns(table).length === 1) || table.indexes.some(index => index.unique && index.columns.length === 1 && index.columns[0] === column.id);
}

function getEffectiveUnique(project: Project, table: Table, column: Column): boolean {
  return getUniqueColumn(table, column) || project.relations.some(relation => relation.kind === 'one-to-one' && relation.fromTableId === table.id && relation.fromColumnId === column.id);
}

function getLength(column: Column): string {
  const type = getType(column);
  if (type === 'VARCHAR') return column.length.trim() || '255';
  if (type === 'CHAR') return column.length.trim() || '1';
  if (type === 'DECIMAL') return column.length.trim().replace(/\s/g, '') || '12,2';
  return '';
}

function getSQLType(column: Column, dialect: Dialect): string {
  const type = getType(column);
  if (dialect === 'sqlite') {
    if (INTEGER_TYPES.has(type) || type === 'BOOLEAN') return 'INTEGER';
    if (type === 'DECIMAL') return `NUMERIC(${getLength(column)})`;
    if (type === 'REAL' || type === 'DOUBLE') return 'REAL';
    if (type === 'BLOB') return 'BLOB';
    return 'TEXT';
  }
  if (type === 'VARCHAR' || type === 'CHAR') return `${type}(${getLength(column)})`;
  if (type === 'DECIMAL') return `DECIMAL(${getLength(column)})`;
  if (dialect === 'mysql') return ({ UUID: 'CHAR(36)', JSON: 'JSON', TIMESTAMPTZ: 'TIMESTAMP', REAL: 'FLOAT' } as Record<string, string>)[type] ?? type;
  return ({ JSON: 'JSONB', BLOB: 'BYTEA', DOUBLE: 'DOUBLE PRECISION' } as Record<string, string>)[type] ?? type;
}

function quoteIdentifier(value: string, dialect: Dialect): string {
  const quote = dialect === 'mysql' ? '`' : '"';
  return `${quote}${value.replaceAll(quote, quote + quote)}${quote}`;
}

function quoteLiteral(value: string, dialect: Dialect): string {
  const escaped = dialect === 'mysql' ? value.replaceAll('\\', '\\\\') : value;
  return `'${escaped.replaceAll("'", "''")}'`;
}

function getLiteralText(raw: string): string {
  return raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2 ? raw.slice(1, -1).replaceAll("''", "'") : raw;
}

const SQLITE_UUID = "(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',(random() & 3)+1,1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))";

function getDefault(column: Column, dialect: Dialect): string | undefined {
  const raw = column.defaultValue.trim();
  if (!raw) return undefined;
  const upper = raw.toUpperCase();
  const type = getType(column);
  if (upper === 'NULL') {
    if (!column.nullable || column.primaryKey) throw new Error('DEFAULT NULL exige um campo que aceite nulo.');
    return 'NULL';
  }
  if (/^(GEN_RANDOM_UUID|UUID|UUID_GENERATE_V4)\(\)$/i.test(raw)) {
    if (type !== 'UUID') throw new Error('A geração de UUID exige o tipo UUID.');
    return dialect === 'postgresql' ? 'gen_random_uuid()' : dialect === 'mysql' ? '(UUID())' : SQLITE_UUID;
  }
  if (['CURRENT_TIMESTAMP', 'CURRENT_DATE', 'CURRENT_TIME', 'NOW()'].includes(upper)) {
    if (!TIME_TYPES.has(type)) throw new Error('Valores de data e hora automáticos exigem um tipo de data ou hora.');
    const token = upper === 'NOW()' ? 'CURRENT_TIMESTAMP' : upper;
    if (type === 'DATE' && token !== 'CURRENT_DATE') throw new Error('Use CURRENT_DATE como padrão do tipo DATE.');
    if (type === 'TIME' && token !== 'CURRENT_TIME') throw new Error('Use CURRENT_TIME como padrão do tipo TIME.');
    if ((type === 'TIMESTAMP' || type === 'TIMESTAMPTZ') && token === 'CURRENT_TIME') throw new Error('Use CURRENT_TIMESTAMP como padrão de timestamp.');
    return dialect === 'mysql' && token !== 'CURRENT_TIMESTAMP' ? `(${token})` : token;
  }
  if (type === 'BOOLEAN') {
    if (!/^(true|false|0|1)$/i.test(raw)) throw new Error('O padrão de BOOLEAN deve ser true, false, 0 ou 1.');
    const truthy = /^(true|1)$/i.test(raw);
    return dialect === 'sqlite' ? (truthy ? '1' : '0') : (truthy ? 'TRUE' : 'FALSE');
  }
  if (NUMBER_TYPES.has(type)) {
    const pattern = INTEGER_TYPES.has(type) ? /^[+-]?\d+$/ : /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
    if (!pattern.test(raw) || !Number.isFinite(Number(raw))) throw new Error('O valor padrão precisa ser um número válido para esse tipo.');
    return raw;
  }
  const literal = getLiteralText(raw);
  if (type === 'UUID' && !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(literal)) throw new Error('Informe um UUID válido ou gen_random_uuid().');
  if (type === 'DATE' && !/^\d{4}-\d{2}-\d{2}$/.test(literal)) throw new Error('O padrão de DATE deve seguir AAAA-MM-DD ou CURRENT_DATE.');
  if (type === 'TIME' && !/^\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(literal)) throw new Error('O padrão de TIME deve seguir HH:MM:SS ou CURRENT_TIME.');
  if (['TIMESTAMP', 'TIMESTAMPTZ'].includes(type) && !/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/.test(literal)) throw new Error('Informe um timestamp ISO ou CURRENT_TIMESTAMP.');
  if (type === 'JSON') {
    try { JSON.parse(literal); } catch { throw new Error('O valor padrão de JSON não contém um JSON válido.'); }
  }
  const quoted = quoteLiteral(literal, dialect);
  return dialect === 'mysql' && ['TEXT', 'BLOB', 'JSON'].includes(type) ? `(${quoted})` : quoted;
}

export type ColumnSQLMetadata = { type: string; defaultSQL: string | undefined; canonicalDefault: string; defaultError?: string };

export function getColumnSQLMetadata(column: Column, dialect: Dialect): ColumnSQLMetadata {
  const metadata = { type: getSQLType(column, dialect), canonicalDefault: column.defaultValue };
  try {
    return { ...metadata, defaultSQL: getDefault(column, dialect) };
  } catch (error) {
    return { ...metadata, defaultSQL: undefined, defaultError: error instanceof Error ? error.message : String(error) };
  }
}

function getIdentifierProblem(name: string): string | undefined {
  if (!name.trim()) return 'O nome não pode ficar vazio.';
  if (name !== name.trim()) return 'Remova os espaços no começo ou no fim do nome.';
  if (/[\u0000-\u001f\u007f]/.test(name)) return 'O nome não pode conter quebras de linha ou caracteres de controle.';
  if (new TextEncoder().encode(name).length > 63) return 'Use um nome de até 63 bytes para preservar a compatibilidade entre bancos.';
  return undefined;
}

function getIndexCoverage(table: Table, columnId: string): boolean {
  return getPrimaryColumns(table)[0]?.id === columnId || table.columns.some(column => column.id === columnId && column.unique) || table.indexes.some(index => index.columns[0] === columnId);
}

function getIndexWidth(table: Table, columnIds: string[]): number {
  return columnIds.reduce((size, columnId) => {
    const column = getColumn(table, columnId);
    if (!column) return size;
    const type = getType(column);
    if (type === 'VARCHAR' || type === 'CHAR') return size + Number(getLength(column)) * 4;
    return size + (type === 'UUID' ? 144 : type === 'BIGINT' ? 8 : type === 'SMALLINT' ? 2 : 16);
  }, 0);
}

export function validateProject(project: Project): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const ids = new Set<string>();
  const tableNames = new Set<string>();
  const schemaIndexNames = new Set<string>();
  const relationNames = new Set<string>();
  const push = (message: string, location: Partial<ValidationIssue> = {}, severity: ValidationIssue['severity'] = 'error') => issues.push({ id: `issue_${issues.length}`, severity, message, ...location });
  const checkId = (id: string, label: string, location: Partial<ValidationIssue>) => { if (!id || ids.has(id)) push(`Identificador interno vazio ou repetido em ${label}.`, location); ids.add(id); };
  if (!['postgresql', 'mysql', 'sqlite'].includes(project.dialect)) push('Escolha PostgreSQL, MySQL ou SQLite.');
  if (project.tables.length === 0) push('Adicione pelo menos uma tabela antes de gerar o SQL.');
  if (project.tables.length > MAX_TABLES) push(`O projeto excede o limite de ${MAX_TABLES} tabelas.`);
  for (const table of project.tables) {
    const location = { tableId: table.id };
    checkId(table.id, `tabela ${table.name}`, location);
    const nameProblem = getIdentifierProblem(table.name);
    if (nameProblem) push(`Tabela ${table.name || '(sem nome)'}: ${nameProblem}`, location);
    if (tableNames.has(getLowerName(table.name))) push(`A tabela ${table.name} está duplicada.`, location);
    tableNames.add(getLowerName(table.name));
    if (table.columns.length === 0) push(`A tabela ${table.name} não tem campos.`, location);
    if (table.columns.length > MAX_COLUMNS) push(`A tabela ${table.name} excede ${MAX_COLUMNS} campos.`, location);
    const primary = getPrimaryColumns(table);
    if (!primary.length) push(`A tabela ${table.name} não tem chave primária.`, location, 'warning');
    if (table.columns.filter(column => column.autoIncrement).length > 1) push(`A tabela ${table.name} possui mais de um campo com autoincremento.`, location);
    const columnNames = new Set<string>();
    for (const column of table.columns) {
      const columnLocation = { ...location, columnId: column.id };
      checkId(column.id, `${table.name}.${column.name}`, columnLocation);
      const columnProblem = getIdentifierProblem(column.name);
      if (columnProblem) push(`${table.name}.${column.name || '(sem nome)'}: ${columnProblem}`, columnLocation);
      if (columnNames.has(getLowerName(column.name))) push(`O campo ${table.name}.${column.name} está duplicado.`, columnLocation);
      columnNames.add(getLowerName(column.name));
      const type = getType(column);
      if (!COLUMN_TYPES.includes(type)) push(`O tipo ${column.type} de ${table.name}.${column.name} não é suportado.`, columnLocation);
      if (type === 'VARCHAR' || type === 'CHAR') {
        const length = getLength(column);
        const max = type === 'CHAR' ? 255 : 16383;
        if (!/^\d+$/.test(length) || Number(length) < 1 || Number(length) > max) push(`${table.name}.${column.name}: informe um tamanho entre 1 e ${max}.`, columnLocation);
      }
      if (type === 'DECIMAL') {
        const match = /^(\d+)(?:,(\d+))?$/.exec(getLength(column));
        const precision = Number(match?.[1]);
        const scale = Number(match?.[2] ?? '0');
        if (!match || precision < 1 || precision > 65 || scale < 0 || scale > Math.min(precision, 30)) push(`${table.name}.${column.name}: DECIMAL deve ter precisão de 1 a 65 e escala de 0 a 30, sem exceder a precisão.`, columnLocation);
        if (project.dialect === 'sqlite') push(`${table.name}.${column.name}: SQLite usa afinidade NUMERIC; precisão decimal fixa não é garantida.`, columnLocation, 'warning');
      }
      if (column.primaryKey && column.nullable) push(`${table.name}.${column.name}: uma chave primária não pode aceitar nulo.`, columnLocation);
      if (column.autoIncrement) {
        if (!INTEGER_TYPES.has(type)) push(`${table.name}.${column.name}: autoincremento exige INTEGER, SMALLINT ou BIGINT.`, columnLocation);
        if (column.defaultValue.trim()) push(`${table.name}.${column.name}: remova o valor padrão ao ativar autoincremento.`, columnLocation);
        if (column.nullable) push(`${table.name}.${column.name}: autoincremento exige NOT NULL.`, columnLocation);
        if (project.dialect === 'sqlite' && (!column.primaryKey || primary.length !== 1)) push(`${table.name}.${column.name}: autoincremento no SQLite exige uma chave primária simples.`, columnLocation);
        if (project.dialect === 'mysql' && !getIndexCoverage(table, column.id)) push(`${table.name}.${column.name}: autoincremento no MySQL exige que o campo seja o primeiro de uma chave ou índice.`, columnLocation);
      }
      try { getDefault(column, project.dialect); } catch (error) { push(`${table.name}.${column.name}: ${(error as Error).message}`, columnLocation); }
      if (project.dialect === 'mysql' && ['TEXT', 'BLOB', 'JSON'].includes(type) && (column.primaryKey || column.unique)) push(`${table.name}.${column.name}: esse tipo não pode ser usado diretamente em uma chave MySQL. Use VARCHAR ou outro tipo indexável.`, columnLocation);
    }
    const indexNames = new Set<string>();
    for (const index of table.indexes) {
      checkId(index.id, `índice ${index.name}`, location);
      const indexProblem = getIdentifierProblem(index.name);
      if (indexProblem) push(`Índice ${index.name || '(sem nome)'}: ${indexProblem}`, location);
      const normalized = getLowerName(index.name);
      if (project.dialect === 'mysql' && normalized === 'primary') push('O nome PRIMARY é reservado para a chave primária no MySQL.', location);
      if (indexNames.has(normalized) || (project.dialect !== 'mysql' && (schemaIndexNames.has(normalized) || tableNames.has(normalized)))) push(`O nome do índice ${index.name} está duplicado ou conflita com uma tabela.`, location);
      indexNames.add(normalized); schemaIndexNames.add(normalized);
      if (!index.columns.length || new Set(index.columns).size !== index.columns.length) push(`O índice ${index.name} precisa de campos sem repetição.`, location);
      for (const columnId of index.columns) {
        const column = getColumn(table, columnId);
        if (!column) push(`O índice ${index.name} aponta para um campo removido.`, location);
        else if (project.dialect === 'mysql' && ['TEXT', 'BLOB', 'JSON'].includes(getType(column))) push(`O índice ${index.name} usa um tipo que exige índice por prefixo ou expressão no MySQL, não suportado neste editor.`, location);
      }
      if (project.dialect === 'mysql' && getIndexWidth(table, index.columns) > 3072) push(`O índice ${index.name} pode exceder 3072 bytes no MySQL com utf8mb4. Reduza o tamanho dos campos.`, location);
    }
    if (project.dialect !== 'mysql' && schemaIndexNames.has(getLowerName(table.name))) push(`A tabela ${table.name} conflita com o nome de um índice.`, location);
    if (project.dialect === 'mysql' && getIndexWidth(table, primary.map(column => column.id)) > 3072) push(`A chave primária de ${table.name} excede o tamanho seguro de 3072 bytes no MySQL.`, location);
    if (project.dialect === 'mysql') for (const column of table.columns.filter(item => item.unique)) if (getIndexWidth(table, [column.id]) > 3072) push(`A chave única ${table.name}.${column.name} excede o tamanho seguro de 3072 bytes no MySQL.`, { tableId: table.id, columnId: column.id });
  }
  const pairs = new Set<string>();
  for (const relation of project.relations) {
    const location = { relationId: relation.id, tableId: relation.fromTableId, columnId: relation.fromColumnId };
    checkId(relation.id, `relação ${relation.name}`, location);
    const nameProblem = getIdentifierProblem(relation.name);
    if (nameProblem) push(`Relação ${relation.name || '(sem nome)'}: ${nameProblem}`, location);
    const relationKey = project.dialect === 'mysql' ? getLowerName(relation.name) : `${relation.fromTableId}:${getLowerName(relation.name)}`;
    if (relationNames.has(relationKey)) push(`O nome da relação ${relation.name} está duplicado.`, location);
    relationNames.add(relationKey);
    if (!REFERENCE_ACTIONS.includes(relation.onDelete) || !REFERENCE_ACTIONS.includes(relation.onUpdate)) push(`A relação ${relation.name} possui uma ação referencial inválida.`, location);
    if (!['one-to-one', 'one-to-many'].includes(relation.kind)) push(`A relação ${relation.name} possui uma cardinalidade inválida.`, location);
    const fromTable = project.tables.find(table => table.id === relation.fromTableId);
    const toTable = project.tables.find(table => table.id === relation.toTableId);
    const from = fromTable && getColumn(fromTable, relation.fromColumnId);
    const to = toTable && getColumn(toTable, relation.toColumnId);
    if (!fromTable || !toTable || !from || !to) { push(`A relação ${relation.name} aponta para uma tabela ou um campo removido.`, location); continue; }
    if (from.id === to.id && fromTable.id === toTable.id) push(`A relação ${relation.name} conecta um campo a ele mesmo. Escolha outro campo para autorreferência.`, location);
    if (!getEffectiveUnique(project, toTable, to)) push(`${relation.name}: ${toTable.name}.${to.name} precisa ser uma chave primária simples ou única.`, location);
    if (getSQLType(from, project.dialect) !== getSQLType(to, project.dialect)) push(`${relation.name}: os tipos de ${fromTable.name}.${from.name} e ${toTable.name}.${to.name} precisam ser compatíveis.`, location);
    if ((relation.onDelete === 'SET NULL' || relation.onUpdate === 'SET NULL') && (!from.nullable || from.primaryKey)) push(`${relation.name}: SET NULL exige um campo de origem que aceite nulo.`, location);
    const pair = `${from.id}:${to.id}`;
    if (pairs.has(pair)) push(`Existe mais de uma relação entre ${fromTable.name}.${from.name} e ${toTable.name}.${to.name}.`, location);
    pairs.add(pair);
    if (project.dialect === 'mysql' && ['TEXT', 'BLOB', 'JSON'].includes(getType(from))) push(`${relation.name}: use um tipo indexável como VARCHAR na chave estrangeira do MySQL.`, location);
    if (project.dialect === 'mysql' && getIndexWidth(fromTable, [from.id]) > 3072) push(`${relation.name}: a chave estrangeira excede o tamanho seguro para índice no MySQL.`, location);
  }
  if (project.relations.length > MAX_RELATIONS) push(`O projeto excede o limite de ${MAX_RELATIONS} relações.`);
  return issues;
}

function getConstraintName(base: string, used: Set<string>): string {
  let name = base.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 55) || 'constraint';
  let suffix = 1;
  const prefix = name;
  while (used.has(getLowerName(name))) name = `${prefix}_${suffix++}`;
  used.add(getLowerName(name));
  return name;
}

function getSQLColumn(column: Column, table: Table, dialect: Dialect): string {
  const parts = [quoteIdentifier(column.name, dialect), getSQLType(column, dialect)];
  const sqliteIdentity = dialect === 'sqlite' && column.autoIncrement;
  if (sqliteIdentity) parts.push('PRIMARY KEY AUTOINCREMENT');
  if (dialect === 'postgresql' && column.autoIncrement) parts.push('GENERATED BY DEFAULT AS IDENTITY');
  if (!column.nullable || column.primaryKey) parts.push('NOT NULL');
  if (dialect === 'mysql' && column.autoIncrement) parts.push('AUTO_INCREMENT');
  const defaultValue = getDefault(column, dialect);
  if (defaultValue !== undefined) parts.push('DEFAULT', defaultValue);
  if (dialect === 'mysql' && column.comment) parts.push('COMMENT', quoteLiteral(column.comment, dialect));
  return `  ${parts.join(' ')}`;
}

function getForeignKeySQL(relation: Relation, project: Project): string {
  const fromTable = project.tables.find(table => table.id === relation.fromTableId)!;
  const toTable = project.tables.find(table => table.id === relation.toTableId)!;
  const from = getColumn(fromTable, relation.fromColumnId)!;
  const to = getColumn(toTable, relation.toColumnId)!;
  const quote = (name: string) => quoteIdentifier(name, project.dialect);
  return `CONSTRAINT ${quote(relation.name)} FOREIGN KEY (${quote(from.name)}) REFERENCES ${quote(toTable.name)} (${quote(to.name)}) ON DELETE ${relation.onDelete} ON UPDATE ${relation.onUpdate}`;
}

export function generateSQL(project: Project): string {
  const errors = validateProject(project).filter(issue => issue.severity === 'error');
  if (errors.length) throw new Error(`Corrija ${errors.length} ${errors.length === 1 ? 'erro' : 'erros'} antes de gerar o SQL:\n${errors.map(issue => issue.message).join('\n')}`);
  const { dialect } = project;
  const quote = (name: string) => quoteIdentifier(name, dialect);
  const lines = [`-- ${project.name.replace(/[\r\n\u2028\u2029]/g, ' ')} · Schema Studio`, `-- Banco: ${DIALECT_NAMES[dialect]}`, '-- Script de criação. Execute em um banco vazio; este arquivo não é uma migração.'];
  if (dialect === 'sqlite') lines.push('-- UUID, datas e JSON são armazenados como TEXT; booleanos como INTEGER.', 'PRAGMA foreign_keys = ON;', 'BEGIN;');
  if (dialect === 'postgresql') lines.push('SET standard_conforming_strings = on;', 'BEGIN;');
  if (dialect === 'mysql') lines.push('-- Requer InnoDB; DDL no MySQL não é revertido por uma transação.', 'SET NAMES utf8mb4;');
  const used = new Set(project.tables.flatMap(table => [table.name, ...table.indexes.map(index => index.name)]).concat(project.relations.map(relation => relation.name)).map(getLowerName));
  const indexStatements: string[] = [];
  for (const table of project.tables) {
    lines.push('');
    if (table.comment) lines.push(...table.comment.split(/[\r\n\u2028\u2029]/).map(line => `-- ${line}`));
    const definitions = table.columns.map(column => getSQLColumn(column, table, dialect));
    const primary = getPrimaryColumns(table);
    if (primary.length && !(dialect === 'sqlite' && primary.length === 1 && primary[0].autoIncrement)) {
      const prefix = dialect === 'mysql' ? '' : `CONSTRAINT ${quote(getConstraintName(`pk_${table.name}`, used))} `;
      definitions.push(`  ${prefix}PRIMARY KEY (${primary.map(column => quote(column.name)).join(', ')})`);
    }
    for (const column of table.columns) {
      const uniqueByRelation = project.relations.some(relation => relation.kind === 'one-to-one' && relation.fromTableId === table.id && relation.fromColumnId === column.id);
      const hasUniqueIndex = table.indexes.some(index => index.unique && index.columns.length === 1 && index.columns[0] === column.id);
      const unique = (column.unique || uniqueByRelation) && !(primary.length === 1 && column.primaryKey) && !hasUniqueIndex;
      if (unique) definitions.push(`  CONSTRAINT ${quote(getConstraintName(`uq_${table.name}_${column.name}`, used))} UNIQUE (${quote(column.name)})`);
    }
    if (dialect === 'sqlite') for (const relation of project.relations.filter(item => item.fromTableId === table.id)) definitions.push(`  ${getForeignKeySQL(relation, project)}`);
    if (dialect === 'mysql') for (const index of table.indexes) definitions.push(`  ${index.unique ? 'UNIQUE ' : ''}INDEX ${quote(index.name)} (${index.columns.map(id => quote(getColumn(table, id)!.name)).join(', ')})`);
    const suffix = dialect === 'mysql' ? ` ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci${table.comment ? ` COMMENT=${quoteLiteral(table.comment, dialect)}` : ''}` : '';
    lines.push(`CREATE TABLE ${quote(table.name)} (\n${definitions.join(',\n')}\n)${suffix};`);
    if (dialect !== 'mysql') for (const index of table.indexes) indexStatements.push(`CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${quote(index.name)} ON ${quote(table.name)} (${index.columns.map(id => quote(getColumn(table, id)!.name)).join(', ')});`);
    const autoIndexedColumns = new Set<string>();
    for (const relation of project.relations.filter(item => item.fromTableId === table.id)) {
      if (getIndexCoverage(table, relation.fromColumnId) || relation.kind === 'one-to-one' || autoIndexedColumns.has(relation.fromColumnId)) continue;
      const column = getColumn(table, relation.fromColumnId)!;
      const name = getConstraintName(`idx_${table.name}_${column.name}`, used);
      indexStatements.push(`CREATE INDEX ${quote(name)} ON ${quote(table.name)} (${quote(column.name)});`);
      autoIndexedColumns.add(relation.fromColumnId);
    }
  }
  if (indexStatements.length) lines.push('', '-- Índices', ...indexStatements);
  if (dialect !== 'sqlite' && project.relations.length) {
    lines.push('', '-- Relações adicionadas depois das tabelas para aceitar dependências circulares.');
    for (const relation of project.relations) {
      const table = project.tables.find(item => item.id === relation.fromTableId)!;
      lines.push(`ALTER TABLE ${quote(table.name)} ADD ${getForeignKeySQL(relation, project)};`);
    }
  }
  if (dialect === 'postgresql') {
    const comments = project.tables.flatMap(table => [
      ...(table.comment ? [`COMMENT ON TABLE ${quote(table.name)} IS ${quoteLiteral(table.comment, dialect)};`] : []),
      ...table.columns.filter(column => column.comment).map(column => `COMMENT ON COLUMN ${quote(table.name)}.${quote(column.name)} IS ${quoteLiteral(column.comment, dialect)};`),
    ]);
    if (comments.length) lines.push('', '-- Documentação', ...comments);
  }
  if (dialect !== 'mysql') lines.push('', 'COMMIT;');
  return `${lines.join('\n')}\n`;
}

type RecordValue = Record<string, unknown>;
function getRecord(input: unknown, label: string): RecordValue {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error(`${label} precisa ser um objeto JSON.`);
  return input as RecordValue;
}
function getString(input: unknown, label: string, fallback = '', maxLength = 4000): string {
  if (input === undefined) return fallback;
  if (typeof input !== 'string' || input.length > maxLength || input.includes('\0')) throw new Error(`${label} precisa ser um texto de até ${maxLength} caracteres, sem caracteres nulos.`);
  return input;
}
function getBoolean(input: unknown, label: string, fallback = false): boolean {
  if (input === undefined) return fallback;
  if (typeof input !== 'boolean') throw new Error(`${label} precisa ser true ou false.`);
  return input;
}
function getList(input: unknown, label: string, limit: number, optional = false): unknown[] {
  if (input === undefined && optional) return [];
  if (!Array.isArray(input) || input.length > limit) throw new Error(`${label} precisa ser uma lista com até ${limit} itens.`);
  return input;
}
function getCoordinate(input: unknown, fallback: number): number {
  if (input === undefined) return fallback;
  if (typeof input !== 'number' || !Number.isFinite(input) || Math.abs(input) > 100000) throw new Error('As posições das tabelas precisam ser números entre -100000 e 100000.');
  return input;
}
function getRequiredName(input: unknown, label: string): string {
  const name = getString(input, label, '', 160).trim();
  if (!name) throw new Error(`${label} é obrigatório.`);
  return name;
}
function getEditableName(input: unknown, label: string): string {
  if (typeof input !== 'string') throw new Error(`${label} precisa ser uma propriedade de texto.`);
  return getString(input, label, '', 160);
}
function getId(input: unknown, label: string): string {
  return input === undefined ? createId() : getRequiredName(input, label);
}
function normalizeColumn(input: unknown): Column {
  const raw = getRecord(input, 'Campo');
  const name = getEditableName(raw.name, 'Nome do campo');
  const type = getString(raw.type, 'Tipo do campo', 'VARCHAR', 40).toUpperCase().trim();
  const normalizedType = TYPE_ALIASES[type] ?? type;
  if (!COLUMN_TYPES.includes(normalizedType)) throw new Error(`Tipo de campo não suportado: ${type}.`);
  const primaryKey = getBoolean(raw.primaryKey, 'Chave primária');
  return { id: getId(raw.id, 'ID do campo'), name, type: normalizedType, length: getString(raw.length, 'Tamanho do campo', normalizedType === 'VARCHAR' ? '255' : '', 40), primaryKey, unique: getBoolean(raw.unique, 'Unicidade'), nullable: getBoolean(raw.nullable, 'Aceita nulo', false), autoIncrement: getBoolean(raw.autoIncrement, 'Autoincremento'), defaultValue: getString(raw.defaultValue, 'Valor padrão', '', 4000), comment: getString(raw.comment, 'Comentário do campo') };
}
function normalizeIndex(input: unknown): TableIndex {
  const raw = getRecord(input, 'Índice');
  return { id: getId(raw.id, 'ID do índice'), name: getEditableName(raw.name, 'Nome do índice'), columns: getList(raw.columns, 'Campos do índice', MAX_COLUMNS).map(id => getRequiredName(id, 'ID de campo no índice')), unique: getBoolean(raw.unique, 'Índice único') };
}
function normalizeTable(input: unknown, index: number): Table {
  const raw = getRecord(input, 'Tabela');
  const color = getString(raw.color, 'Cor da tabela', TABLE_COLORS[index % TABLE_COLORS.length], 30);
  if (!/^#[0-9a-f]{6}$/i.test(color)) throw new Error('A cor da tabela precisa ser hexadecimal, como #ed9365.');
  return { id: getId(raw.id, 'ID da tabela'), name: getEditableName(raw.name, 'Nome da tabela'), comment: getString(raw.comment, 'Comentário da tabela'), color, x: getCoordinate(raw.x, (index % 3) * 390), y: getCoordinate(raw.y, Math.floor(index / 3) * 400), columns: getList(raw.columns, 'Campos da tabela', MAX_COLUMNS).map(normalizeColumn), indexes: getList(raw.indexes, 'Índices da tabela', 80, true).map(normalizeIndex) };
}
function normalizeRelation(input: unknown): Relation {
  const raw = getRecord(input, 'Relação');
  const onDelete = getString(raw.onDelete, 'ON DELETE', 'RESTRICT', 20).toUpperCase() as ReferenceAction;
  const onUpdate = getString(raw.onUpdate, 'ON UPDATE', 'CASCADE', 20).toUpperCase() as ReferenceAction;
  const kind = getString(raw.kind, 'Cardinalidade', 'one-to-many', 30);
  if (!REFERENCE_ACTIONS.includes(onDelete) || !REFERENCE_ACTIONS.includes(onUpdate)) throw new Error('A ação referencial deve ser NO ACTION, RESTRICT, CASCADE ou SET NULL.');
  if (kind !== 'one-to-one' && kind !== 'one-to-many') throw new Error('A cardinalidade deve ser one-to-one ou one-to-many.');
  return { id: getId(raw.id, 'ID da relação'), name: getEditableName(raw.name, 'Nome da relação'), fromTableId: getRequiredName(raw.fromTableId, 'Tabela de origem'), fromColumnId: getRequiredName(raw.fromColumnId, 'Campo de origem'), toTableId: getRequiredName(raw.toTableId, 'Tabela de destino'), toColumnId: getRequiredName(raw.toColumnId, 'Campo de destino'), onDelete, onUpdate, kind };
}

export function normalizeProject(input: unknown): Project {
  const raw = getRecord(input, 'Projeto');
  if (raw.version !== undefined && raw.version !== 1) throw new Error('Versão de projeto não suportada. Use um projeto Schema Studio versão 1.');
  const dialect = getString(raw.dialect, 'Banco de dados', 'postgresql', 20);
  if (!['postgresql', 'mysql', 'sqlite'].includes(dialect)) throw new Error('Banco de dados inválido. Escolha postgresql, mysql ou sqlite.');
  const updatedAt = getString(raw.updatedAt, 'Data da atualização', new Date().toISOString(), 80);
  if (Number.isNaN(Date.parse(updatedAt))) throw new Error('A data de atualização do projeto é inválida.');
  return { version: 1, id: getId(raw.id, 'ID do projeto'), name: getString(raw.name, 'Nome do projeto', 'Meu projeto', 160).trim() || 'Meu projeto', description: getString(raw.description, 'Descrição do projeto', '', 16000), dialect: dialect as Dialect, tables: getList(raw.tables, 'Tabelas do projeto', MAX_TABLES).map(normalizeTable), relations: getList(raw.relations, 'Relações do projeto', MAX_RELATIONS, true).map(normalizeRelation), updatedAt };
}

const markdownText = (value: string): string => value.replaceAll('\\', '\\\\').replaceAll('|', '\\|').replace(/[\r\n]+/g, ' ').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const markdownCode = (value: string): string => `\`${markdownText(value).replaceAll('`', '&#96;')}\``;

function markdownDefault(metadata: ColumnSQLMetadata): string {
  if (metadata.defaultError) return `**Inválido no modelo:** ${markdownCode(metadata.canonicalDefault)} — ${markdownText(metadata.defaultError)}`;
  return metadata.defaultSQL === undefined ? '—' : markdownCode(metadata.defaultSQL);
}

export function exportProjectMarkdown(project: Project): string {
  const lines = [`# ${markdownText(project.name)}`, '', markdownText(project.description), '', `**Banco:** ${DIALECT_NAMES[project.dialect]}`, `**Estrutura:** ${project.tables.length} tabelas · ${project.relations.length} relações`, '', 'Os tipos e padrões SQL abaixo correspondem ao banco selecionado. Valores padrão inválidos são preservados com a indicação "Inválido no modelo".', ''];
  for (const table of project.tables) {
    lines.push(`## ${markdownCode(table.name)}`, '', markdownText(table.comment), '', '| Campo | Tipo | PK | Único | Nulo | Auto | Padrão SQL | Descrição |', '| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const column of table.columns) {
      const metadata = getColumnSQLMetadata(column, project.dialect);
      lines.push(`| ${markdownCode(column.name)} | ${markdownCode(metadata.type)} | ${column.primaryKey ? 'Sim' : ''} | ${getEffectiveUnique(project, table, column) ? 'Sim' : ''} | ${column.nullable ? 'Sim' : 'Não'} | ${column.autoIncrement ? 'Sim' : ''} | ${markdownDefault(metadata)} | ${markdownText(column.comment)} |`);
    }
    if (table.indexes.length) {
      lines.push('', '### Índices', '', '| Nome | Campos | Único |', '| --- | --- | --- |');
      for (const index of table.indexes) lines.push(`| ${markdownCode(index.name)} | ${index.columns.map(id => markdownCode(getColumn(table, id)?.name ?? '(campo ausente)')).join(', ')} | ${index.unique ? 'Sim' : 'Não'} |`);
    }
    lines.push('');
  }
  if (project.relations.length) {
    lines.push('## Relacionamentos', '', '| Nome | Origem (FK) | Destino | Cardinalidade | ON DELETE | ON UPDATE |', '| --- | --- | --- | --- | --- | --- |');
    for (const relation of project.relations) {
      const from = project.tables.find(table => table.id === relation.fromTableId);
      const to = project.tables.find(table => table.id === relation.toTableId);
      lines.push(`| ${markdownCode(relation.name)} | ${markdownCode(`${from?.name ?? '? '}.${from ? getColumn(from, relation.fromColumnId)?.name ?? '?' : '?'}`)} | ${markdownCode(`${to?.name ?? '?'}.${to ? getColumn(to, relation.toColumnId)?.name ?? '?' : '?'}`)} | ${relation.kind === 'one-to-one' ? '1:1' : 'N:1'} | ${relation.onDelete} | ${relation.onUpdate} |`);
    }
  }
  lines.push('', '---', '', 'Exportado pelo Schema Studio. Uma relação N:N é modelada com tabela intermediária. As relações do editor usam uma coluna por chave estrangeira.');
  return `${lines.join('\n')}\n`;
}

type DemoField = [string, string?, Partial<Column>?];
function getDemoTable(name: string, comment: string, color: string, x: number, y: number, fields: DemoField[]): Table {
  return { id: `table_${name}`, name, comment, color, x, y, indexes: [], columns: fields.map(([fieldName, type, overrides]) => createColumn(fieldName, { id: `${name}_${fieldName}`, ...(type ? { type, length: type === 'VARCHAR' ? '255' : '' } : {}), ...overrides })) };
}
function getDemoRelation(from: string, column: string, to: string, onDelete: ReferenceAction = 'CASCADE', kind: Relation['kind'] = 'one-to-many'): Relation {
  return { id: `relation_${from}_${column}`, name: `fk_${from}_${column}`, fromTableId: `table_${from}`, fromColumnId: `${from}_${column}`, toTableId: `table_${to}`, toColumnId: `${to}_id`, onDelete, onUpdate: 'CASCADE', kind };
}
const ID: DemoField = ['id'];
const CREATED: DemoField = ['created_at', 'TIMESTAMP', { defaultValue: 'CURRENT_TIMESTAMP' }];
const fk = (name: string, nullable = false): DemoField => [name, 'UUID', { nullable }];
const field = (name: string, type = 'VARCHAR', overrides: Partial<Column> = {}): DemoField => [name, type, overrides];

function getMusicSchema(): Pick<Project, 'name' | 'description' | 'tables' | 'relations'> {
  const tables = [
    getDemoTable('users', 'Pessoas que criam e organizam suas playlists.', TABLE_COLORS[0], 20, 20, [ID, field('name'), field('email', 'VARCHAR', { unique: true }), field('avatar_url', 'TEXT', { nullable: true }), CREATED]),
    getDemoTable('playlists', 'Coleções de músicas criadas pelos usuários.', TABLE_COLORS[1], 420, 20, [ID, fk('user_id'), field('name'), field('description', 'TEXT', { nullable: true }), field('is_public', 'BOOLEAN', { defaultValue: 'true' }), CREATED]),
    getDemoTable('playlist_tracks', 'Tabela intermediária que organiza as músicas de cada playlist.', TABLE_COLORS[2], 820, 20, [fk('playlist_id'), fk('track_id'), field('position', 'INTEGER', { defaultValue: '0' }), field('added_at', 'TIMESTAMP', { defaultValue: 'CURRENT_TIMESTAMP' })]),
    getDemoTable('artists', 'Artistas responsáveis pelos álbuns e pelas faixas.', TABLE_COLORS[4], 20, 410, [ID, field('name'), field('bio', 'TEXT', { nullable: true }), field('image_url', 'TEXT', { nullable: true })]),
    getDemoTable('albums', 'Álbuns publicados por cada artista.', TABLE_COLORS[3], 420, 420, [ID, fk('artist_id'), field('title'), field('release_date', 'DATE', { nullable: true }), field('cover_url', 'TEXT', { nullable: true })]),
    getDemoTable('tracks', 'Catálogo de músicas disponíveis.', TABLE_COLORS[5], 820, 380, [ID, fk('album_id'), fk('artist_id'), field('title'), field('duration_seconds', 'INTEGER'), field('audio_url', 'TEXT'), CREATED]),
  ];
  tables[2].columns[0].primaryKey = true;
  tables[2].columns[1].primaryKey = true;
  tables[2].indexes = [{ id: 'index_playlist_tracks_order', name: 'uq_playlist_tracks_position', columns: ['playlist_tracks_playlist_id', 'playlist_tracks_position'], unique: true }];
  return { name: 'Musicbox', description: 'Uma plataforma de música com usuários, playlists, artistas, álbuns e faixas. Cada usuário cria playlists e organiza suas músicas favoritas.', tables, relations: [getDemoRelation('playlists', 'user_id', 'users'), getDemoRelation('playlist_tracks', 'playlist_id', 'playlists'), getDemoRelation('playlist_tracks', 'track_id', 'tracks'), getDemoRelation('albums', 'artist_id', 'artists', 'RESTRICT'), getDemoRelation('tracks', 'album_id', 'albums', 'RESTRICT'), getDemoRelation('tracks', 'artist_id', 'artists', 'RESTRICT')] };
}

function getCommerceSchema(): Pick<Project, 'name' | 'description' | 'tables' | 'relations'> {
  return { name: 'Mercado', description: 'Loja virtual com clientes, produtos, categorias, pedidos e pagamentos.', tables: [
    getDemoTable('customers', 'Clientes da loja.', TABLE_COLORS[0], 20, 20, [ID, field('name'), field('email', 'VARCHAR', { unique: true }), CREATED]),
    getDemoTable('orders', 'Pedidos realizados pelos clientes.', TABLE_COLORS[1], 420, 20, [ID, fk('customer_id'), field('status', 'VARCHAR', { length: '30', defaultValue: 'pending' }), field('total', 'DECIMAL', { length: '12,2', defaultValue: '0' }), CREATED]),
    getDemoTable('order_items', 'Produtos e preços registrados no momento da compra.', TABLE_COLORS[2], 820, 20, [ID, fk('order_id'), fk('product_id'), field('quantity', 'INTEGER', { defaultValue: '1' }), field('unit_price', 'DECIMAL', { length: '12,2' })]),
    getDemoTable('categories', 'Categorias do catálogo.', TABLE_COLORS[4], 20, 390, [ID, field('name'), field('slug', 'VARCHAR', { unique: true })]),
    getDemoTable('products', 'Produtos disponíveis no catálogo.', TABLE_COLORS[3], 420, 390, [ID, fk('category_id', true), field('name'), field('sku', 'VARCHAR', { length: '80', unique: true }), field('price', 'DECIMAL', { length: '12,2' }), field('stock', 'INTEGER', { defaultValue: '0' })]),
    getDemoTable('payments', 'Tentativas e confirmações de pagamento.', TABLE_COLORS[5], 820, 390, [ID, fk('order_id'), field('amount', 'DECIMAL', { length: '12,2' }), field('status', 'VARCHAR', { length: '30', defaultValue: 'pending' }), field('paid_at', 'TIMESTAMP', { nullable: true })]),
  ], relations: [getDemoRelation('orders', 'customer_id', 'customers', 'RESTRICT'), getDemoRelation('order_items', 'order_id', 'orders'), getDemoRelation('order_items', 'product_id', 'products', 'RESTRICT'), getDemoRelation('products', 'category_id', 'categories', 'SET NULL'), getDemoRelation('payments', 'order_id', 'orders', 'RESTRICT')] };
}

function getSaaSSchema(): Pick<Project, 'name' | 'description' | 'tables' | 'relations'> {
  const tables = [
    getDemoTable('users', 'Pessoas com acesso à plataforma.', TABLE_COLORS[0], 20, 20, [ID, field('name'), field('email', 'VARCHAR', { unique: true }), CREATED]),
    getDemoTable('memberships', 'Participações dos usuários em organizações.', TABLE_COLORS[1], 420, 20, [ID, fk('user_id'), fk('organization_id'), field('role', 'VARCHAR', { length: '30', defaultValue: 'member' }), CREATED]),
    getDemoTable('organizations', 'Espaços de trabalho independentes.', TABLE_COLORS[2], 820, 20, [ID, field('name'), field('slug', 'VARCHAR', { unique: true }), CREATED]),
    getDemoTable('projects', 'Projetos das organizações.', TABLE_COLORS[4], 20, 410, [ID, fk('organization_id'), field('name'), field('description', 'TEXT', { nullable: true }), CREATED]),
    getDemoTable('tasks', 'Tarefas e responsáveis de cada projeto.', TABLE_COLORS[3], 420, 410, [ID, fk('project_id'), fk('assignee_id', true), field('title'), field('status', 'VARCHAR', { length: '30', defaultValue: 'todo' }), field('due_date', 'DATE', { nullable: true }), CREATED]),
    getDemoTable('subscriptions', 'Plano e situação da assinatura de cada organização.', TABLE_COLORS[5], 820, 410, [ID, fk('organization_id'), field('plan', 'VARCHAR', { length: '30', defaultValue: 'free' }), field('status', 'VARCHAR', { length: '30', defaultValue: 'active' }), field('renewal_at', 'TIMESTAMP', { nullable: true })]),
  ];
  tables[1].indexes = [{ id: 'index_membership_pair', name: 'uq_memberships_user_org', columns: ['memberships_user_id', 'memberships_organization_id'], unique: true }];
  return { name: 'Workspace', description: 'SaaS com organizações, equipes, projetos, tarefas e assinaturas.', tables, relations: [getDemoRelation('memberships', 'user_id', 'users'), getDemoRelation('memberships', 'organization_id', 'organizations'), getDemoRelation('projects', 'organization_id', 'organizations'), getDemoRelation('tasks', 'project_id', 'projects'), getDemoRelation('tasks', 'assignee_id', 'users', 'SET NULL'), getDemoRelation('subscriptions', 'organization_id', 'organizations', 'CASCADE', 'one-to-one')] };
}

export function createDemoProject(template: Template = 'music'): Project {
  const schema = template === 'music' ? getMusicSchema() : template === 'commerce' ? getCommerceSchema() : template === 'saas' ? getSaaSSchema() : { name: 'Novo projeto', description: '', tables: [], relations: [] };
  return { version: 1, id: `project_${template}`, dialect: 'postgresql', updatedAt: new Date().toISOString(), ...schema };
}
