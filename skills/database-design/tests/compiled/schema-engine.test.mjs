var __defProp = Object.defineProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// tests/schema-engine.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";

// source/schema-engine.ts
var schema_engine_exports = {};
__export(schema_engine_exports, {
  COLUMN_TYPES: () => COLUMN_TYPES,
  TABLE_COLORS: () => TABLE_COLORS,
  createColumn: () => createColumn,
  createDemoProject: () => createDemoProject,
  createId: () => createId,
  createTable: () => createTable,
  exportProjectMarkdown: () => exportProjectMarkdown,
  generateSQL: () => generateSQL,
  getColumnSQLMetadata: () => getColumnSQLMetadata,
  normalizeProject: () => normalizeProject,
  validateProject: () => validateProject
});
var COLUMN_TYPES = ["UUID", "VARCHAR", "CHAR", "TEXT", "INTEGER", "SMALLINT", "BIGINT", "DECIMAL", "REAL", "DOUBLE", "BOOLEAN", "DATE", "TIME", "TIMESTAMP", "TIMESTAMPTZ", "JSON", "BLOB"];
var TABLE_COLORS = ["#ed9365", "#a99bea", "#68b8d0", "#84b991", "#ddb868", "#d58db9", "#8ba6dc", "#a1aaa5"];
var TYPE_ALIASES = { INT: "INTEGER", INT4: "INTEGER", INT8: "BIGINT", NUMERIC: "DECIMAL", DATETIME: "TIMESTAMP", JSONB: "JSON", FLOAT: "REAL", "DOUBLE PRECISION": "DOUBLE", BYTEA: "BLOB", BOOL: "BOOLEAN" };
var REFERENCE_ACTIONS = ["NO ACTION", "RESTRICT", "CASCADE", "SET NULL"];
var DIALECT_NAMES = { postgresql: "PostgreSQL", mysql: "MySQL 8.0.13+", sqlite: "SQLite 3" };
var INTEGER_TYPES = /* @__PURE__ */ new Set(["INTEGER", "SMALLINT", "BIGINT"]);
var NUMBER_TYPES = /* @__PURE__ */ new Set([...INTEGER_TYPES, "DECIMAL", "REAL", "DOUBLE"]);
var TIME_TYPES = /* @__PURE__ */ new Set(["DATE", "TIME", "TIMESTAMP", "TIMESTAMPTZ"]);
var MAX_TABLES = 120;
var MAX_COLUMNS = 160;
var MAX_RELATIONS = 600;
function createId() {
  return globalThis.crypto?.randomUUID?.() ?? `id_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 11)}`;
}
function createColumn(name = "new_column", overrides = {}) {
  const isId = name === "id";
  return { id: createId(), name, type: isId ? "UUID" : "VARCHAR", length: isId ? "" : "255", primaryKey: isId, unique: false, nullable: false, autoIncrement: false, defaultValue: isId ? "gen_random_uuid()" : "", comment: "", ...overrides };
}
function createTable(name = "new_table", x = 100, y = 100) {
  return { id: createId(), name, comment: "", color: TABLE_COLORS[0], x, y, columns: [createColumn("id"), createColumn("created_at", { type: "TIMESTAMP", length: "", defaultValue: "CURRENT_TIMESTAMP" })], indexes: [] };
}
var getType = (column) => TYPE_ALIASES[column.type.trim().toUpperCase()] ?? column.type.trim().toUpperCase();
var getPrimaryColumns = (table) => table.columns.filter((column) => column.primaryKey);
var getLowerName = (name) => name.trim().toLocaleLowerCase("en-US");
var getColumn = (table, id) => table.columns.find((column) => column.id === id);
function getUniqueColumn(table, column) {
  return column.unique || column.primaryKey && getPrimaryColumns(table).length === 1 || table.indexes.some((index) => index.unique && index.columns.length === 1 && index.columns[0] === column.id);
}
function getEffectiveUnique(project, table, column) {
  return getUniqueColumn(table, column) || project.relations.some((relation) => relation.kind === "one-to-one" && relation.fromTableId === table.id && relation.fromColumnId === column.id);
}
function getLength(column) {
  const type = getType(column);
  if (type === "VARCHAR") return column.length.trim() || "255";
  if (type === "CHAR") return column.length.trim() || "1";
  if (type === "DECIMAL") return column.length.trim().replace(/\s/g, "") || "12,2";
  return "";
}
function getSQLType(column, dialect) {
  const type = getType(column);
  if (dialect === "sqlite") {
    if (INTEGER_TYPES.has(type) || type === "BOOLEAN") return "INTEGER";
    if (type === "DECIMAL") return `NUMERIC(${getLength(column)})`;
    if (type === "REAL" || type === "DOUBLE") return "REAL";
    if (type === "BLOB") return "BLOB";
    return "TEXT";
  }
  if (type === "VARCHAR" || type === "CHAR") return `${type}(${getLength(column)})`;
  if (type === "DECIMAL") return `DECIMAL(${getLength(column)})`;
  if (dialect === "mysql") return { UUID: "CHAR(36)", JSON: "JSON", TIMESTAMPTZ: "TIMESTAMP", REAL: "FLOAT" }[type] ?? type;
  return { JSON: "JSONB", BLOB: "BYTEA", DOUBLE: "DOUBLE PRECISION" }[type] ?? type;
}
function quoteIdentifier(value, dialect) {
  const quote = dialect === "mysql" ? "`" : '"';
  return `${quote}${value.replaceAll(quote, quote + quote)}${quote}`;
}
function quoteLiteral(value, dialect) {
  const escaped = dialect === "mysql" ? value.replaceAll("\\", "\\\\") : value;
  return `'${escaped.replaceAll("'", "''")}'`;
}
function getLiteralText(raw) {
  return raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2 ? raw.slice(1, -1).replaceAll("''", "'") : raw;
}
var SQLITE_UUID = "(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',(random() & 3)+1,1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))";
function getDefault(column, dialect) {
  const raw = column.defaultValue.trim();
  if (!raw) return void 0;
  const upper = raw.toUpperCase();
  const type = getType(column);
  if (upper === "NULL") {
    if (!column.nullable || column.primaryKey) throw new Error("DEFAULT NULL exige um campo que aceite nulo.");
    return "NULL";
  }
  if (/^(GEN_RANDOM_UUID|UUID|UUID_GENERATE_V4)\(\)$/i.test(raw)) {
    if (type !== "UUID") throw new Error("A gera\xE7\xE3o de UUID exige o tipo UUID.");
    return dialect === "postgresql" ? "gen_random_uuid()" : dialect === "mysql" ? "(UUID())" : SQLITE_UUID;
  }
  if (["CURRENT_TIMESTAMP", "CURRENT_DATE", "CURRENT_TIME", "NOW()"].includes(upper)) {
    if (!TIME_TYPES.has(type)) throw new Error("Valores de data e hora autom\xE1ticos exigem um tipo de data ou hora.");
    const token = upper === "NOW()" ? "CURRENT_TIMESTAMP" : upper;
    if (type === "DATE" && token !== "CURRENT_DATE") throw new Error("Use CURRENT_DATE como padr\xE3o do tipo DATE.");
    if (type === "TIME" && token !== "CURRENT_TIME") throw new Error("Use CURRENT_TIME como padr\xE3o do tipo TIME.");
    if ((type === "TIMESTAMP" || type === "TIMESTAMPTZ") && token === "CURRENT_TIME") throw new Error("Use CURRENT_TIMESTAMP como padr\xE3o de timestamp.");
    return dialect === "mysql" && token !== "CURRENT_TIMESTAMP" ? `(${token})` : token;
  }
  if (type === "BOOLEAN") {
    if (!/^(true|false|0|1)$/i.test(raw)) throw new Error("O padr\xE3o de BOOLEAN deve ser true, false, 0 ou 1.");
    const truthy = /^(true|1)$/i.test(raw);
    return dialect === "sqlite" ? truthy ? "1" : "0" : truthy ? "TRUE" : "FALSE";
  }
  if (NUMBER_TYPES.has(type)) {
    const pattern = INTEGER_TYPES.has(type) ? /^[+-]?\d+$/ : /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
    if (!pattern.test(raw) || !Number.isFinite(Number(raw))) throw new Error("O valor padr\xE3o precisa ser um n\xFAmero v\xE1lido para esse tipo.");
    return raw;
  }
  const literal = getLiteralText(raw);
  if (type === "UUID" && !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(literal)) throw new Error("Informe um UUID v\xE1lido ou gen_random_uuid().");
  if (type === "DATE" && !/^\d{4}-\d{2}-\d{2}$/.test(literal)) throw new Error("O padr\xE3o de DATE deve seguir AAAA-MM-DD ou CURRENT_DATE.");
  if (type === "TIME" && !/^\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(literal)) throw new Error("O padr\xE3o de TIME deve seguir HH:MM:SS ou CURRENT_TIME.");
  if (["TIMESTAMP", "TIMESTAMPTZ"].includes(type) && !/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/.test(literal)) throw new Error("Informe um timestamp ISO ou CURRENT_TIMESTAMP.");
  if (type === "JSON") {
    try {
      JSON.parse(literal);
    } catch {
      throw new Error("O valor padr\xE3o de JSON n\xE3o cont\xE9m um JSON v\xE1lido.");
    }
  }
  const quoted = quoteLiteral(literal, dialect);
  return dialect === "mysql" && ["TEXT", "BLOB", "JSON"].includes(type) ? `(${quoted})` : quoted;
}
function getColumnSQLMetadata(column, dialect) {
  const metadata = { type: getSQLType(column, dialect), canonicalDefault: column.defaultValue };
  try {
    return { ...metadata, defaultSQL: getDefault(column, dialect) };
  } catch (error) {
    return { ...metadata, defaultSQL: void 0, defaultError: error instanceof Error ? error.message : String(error) };
  }
}
function getIdentifierProblem(name) {
  if (!name.trim()) return "O nome n\xE3o pode ficar vazio.";
  if (name !== name.trim()) return "Remova os espa\xE7os no come\xE7o ou no fim do nome.";
  if (/[\u0000-\u001f\u007f]/.test(name)) return "O nome n\xE3o pode conter quebras de linha ou caracteres de controle.";
  if (new TextEncoder().encode(name).length > 63) return "Use um nome de at\xE9 63 bytes para preservar a compatibilidade entre bancos.";
  return void 0;
}
function getIndexCoverage(table, columnId) {
  return getPrimaryColumns(table)[0]?.id === columnId || table.columns.some((column) => column.id === columnId && column.unique) || table.indexes.some((index) => index.columns[0] === columnId);
}
function getIndexWidth(table, columnIds) {
  return columnIds.reduce((size, columnId) => {
    const column = getColumn(table, columnId);
    if (!column) return size;
    const type = getType(column);
    if (type === "VARCHAR" || type === "CHAR") return size + Number(getLength(column)) * 4;
    return size + (type === "UUID" ? 144 : type === "BIGINT" ? 8 : type === "SMALLINT" ? 2 : 16);
  }, 0);
}
function validateProject(project) {
  const issues = [];
  const ids = /* @__PURE__ */ new Set();
  const tableNames = /* @__PURE__ */ new Set();
  const schemaIndexNames = /* @__PURE__ */ new Set();
  const relationNames = /* @__PURE__ */ new Set();
  const push = (message, location = {}, severity = "error") => issues.push({ id: `issue_${issues.length}`, severity, message, ...location });
  const checkId = (id, label, location) => {
    if (!id || ids.has(id)) push(`Identificador interno vazio ou repetido em ${label}.`, location);
    ids.add(id);
  };
  if (!["postgresql", "mysql", "sqlite"].includes(project.dialect)) push("Escolha PostgreSQL, MySQL ou SQLite.");
  if (project.tables.length === 0) push("Adicione pelo menos uma tabela antes de gerar o SQL.");
  if (project.tables.length > MAX_TABLES) push(`O projeto excede o limite de ${MAX_TABLES} tabelas.`);
  for (const table of project.tables) {
    const location = { tableId: table.id };
    checkId(table.id, `tabela ${table.name}`, location);
    const nameProblem = getIdentifierProblem(table.name);
    if (nameProblem) push(`Tabela ${table.name || "(sem nome)"}: ${nameProblem}`, location);
    if (tableNames.has(getLowerName(table.name))) push(`A tabela ${table.name} est\xE1 duplicada.`, location);
    tableNames.add(getLowerName(table.name));
    if (table.columns.length === 0) push(`A tabela ${table.name} n\xE3o tem campos.`, location);
    if (table.columns.length > MAX_COLUMNS) push(`A tabela ${table.name} excede ${MAX_COLUMNS} campos.`, location);
    const primary = getPrimaryColumns(table);
    if (!primary.length) push(`A tabela ${table.name} n\xE3o tem chave prim\xE1ria.`, location, "warning");
    if (table.columns.filter((column) => column.autoIncrement).length > 1) push(`A tabela ${table.name} possui mais de um campo com autoincremento.`, location);
    const columnNames = /* @__PURE__ */ new Set();
    for (const column of table.columns) {
      const columnLocation = { ...location, columnId: column.id };
      checkId(column.id, `${table.name}.${column.name}`, columnLocation);
      const columnProblem = getIdentifierProblem(column.name);
      if (columnProblem) push(`${table.name}.${column.name || "(sem nome)"}: ${columnProblem}`, columnLocation);
      if (columnNames.has(getLowerName(column.name))) push(`O campo ${table.name}.${column.name} est\xE1 duplicado.`, columnLocation);
      columnNames.add(getLowerName(column.name));
      const type = getType(column);
      if (!COLUMN_TYPES.includes(type)) push(`O tipo ${column.type} de ${table.name}.${column.name} n\xE3o \xE9 suportado.`, columnLocation);
      if (type === "VARCHAR" || type === "CHAR") {
        const length = getLength(column);
        const max = type === "CHAR" ? 255 : 16383;
        if (!/^\d+$/.test(length) || Number(length) < 1 || Number(length) > max) push(`${table.name}.${column.name}: informe um tamanho entre 1 e ${max}.`, columnLocation);
      }
      if (type === "DECIMAL") {
        const match = /^(\d+)(?:,(\d+))?$/.exec(getLength(column));
        const precision = Number(match?.[1]);
        const scale = Number(match?.[2] ?? "0");
        if (!match || precision < 1 || precision > 65 || scale < 0 || scale > Math.min(precision, 30)) push(`${table.name}.${column.name}: DECIMAL deve ter precis\xE3o de 1 a 65 e escala de 0 a 30, sem exceder a precis\xE3o.`, columnLocation);
        if (project.dialect === "sqlite") push(`${table.name}.${column.name}: SQLite usa afinidade NUMERIC; precis\xE3o decimal fixa n\xE3o \xE9 garantida.`, columnLocation, "warning");
      }
      if (column.primaryKey && column.nullable) push(`${table.name}.${column.name}: uma chave prim\xE1ria n\xE3o pode aceitar nulo.`, columnLocation);
      if (column.autoIncrement) {
        if (!INTEGER_TYPES.has(type)) push(`${table.name}.${column.name}: autoincremento exige INTEGER, SMALLINT ou BIGINT.`, columnLocation);
        if (column.defaultValue.trim()) push(`${table.name}.${column.name}: remova o valor padr\xE3o ao ativar autoincremento.`, columnLocation);
        if (column.nullable) push(`${table.name}.${column.name}: autoincremento exige NOT NULL.`, columnLocation);
        if (project.dialect === "sqlite" && (!column.primaryKey || primary.length !== 1)) push(`${table.name}.${column.name}: autoincremento no SQLite exige uma chave prim\xE1ria simples.`, columnLocation);
        if (project.dialect === "mysql" && !getIndexCoverage(table, column.id)) push(`${table.name}.${column.name}: autoincremento no MySQL exige que o campo seja o primeiro de uma chave ou \xEDndice.`, columnLocation);
      }
      try {
        getDefault(column, project.dialect);
      } catch (error) {
        push(`${table.name}.${column.name}: ${error.message}`, columnLocation);
      }
      if (project.dialect === "mysql" && ["TEXT", "BLOB", "JSON"].includes(type) && (column.primaryKey || column.unique)) push(`${table.name}.${column.name}: esse tipo n\xE3o pode ser usado diretamente em uma chave MySQL. Use VARCHAR ou outro tipo index\xE1vel.`, columnLocation);
    }
    const indexNames = /* @__PURE__ */ new Set();
    for (const index of table.indexes) {
      checkId(index.id, `\xEDndice ${index.name}`, location);
      const indexProblem = getIdentifierProblem(index.name);
      if (indexProblem) push(`\xCDndice ${index.name || "(sem nome)"}: ${indexProblem}`, location);
      const normalized = getLowerName(index.name);
      if (project.dialect === "mysql" && normalized === "primary") push("O nome PRIMARY \xE9 reservado para a chave prim\xE1ria no MySQL.", location);
      if (indexNames.has(normalized) || project.dialect !== "mysql" && (schemaIndexNames.has(normalized) || tableNames.has(normalized))) push(`O nome do \xEDndice ${index.name} est\xE1 duplicado ou conflita com uma tabela.`, location);
      indexNames.add(normalized);
      schemaIndexNames.add(normalized);
      if (!index.columns.length || new Set(index.columns).size !== index.columns.length) push(`O \xEDndice ${index.name} precisa de campos sem repeti\xE7\xE3o.`, location);
      for (const columnId of index.columns) {
        const column = getColumn(table, columnId);
        if (!column) push(`O \xEDndice ${index.name} aponta para um campo removido.`, location);
        else if (project.dialect === "mysql" && ["TEXT", "BLOB", "JSON"].includes(getType(column))) push(`O \xEDndice ${index.name} usa um tipo que exige \xEDndice por prefixo ou express\xE3o no MySQL, n\xE3o suportado neste editor.`, location);
      }
      if (project.dialect === "mysql" && getIndexWidth(table, index.columns) > 3072) push(`O \xEDndice ${index.name} pode exceder 3072 bytes no MySQL com utf8mb4. Reduza o tamanho dos campos.`, location);
    }
    if (project.dialect !== "mysql" && schemaIndexNames.has(getLowerName(table.name))) push(`A tabela ${table.name} conflita com o nome de um \xEDndice.`, location);
    if (project.dialect === "mysql" && getIndexWidth(table, primary.map((column) => column.id)) > 3072) push(`A chave prim\xE1ria de ${table.name} excede o tamanho seguro de 3072 bytes no MySQL.`, location);
    if (project.dialect === "mysql") {
      for (const column of table.columns.filter((item) => item.unique)) if (getIndexWidth(table, [column.id]) > 3072) push(`A chave \xFAnica ${table.name}.${column.name} excede o tamanho seguro de 3072 bytes no MySQL.`, { tableId: table.id, columnId: column.id });
    }
  }
  const pairs = /* @__PURE__ */ new Set();
  for (const relation of project.relations) {
    const location = { relationId: relation.id, tableId: relation.fromTableId, columnId: relation.fromColumnId };
    checkId(relation.id, `rela\xE7\xE3o ${relation.name}`, location);
    const nameProblem = getIdentifierProblem(relation.name);
    if (nameProblem) push(`Rela\xE7\xE3o ${relation.name || "(sem nome)"}: ${nameProblem}`, location);
    const relationKey = project.dialect === "mysql" ? getLowerName(relation.name) : `${relation.fromTableId}:${getLowerName(relation.name)}`;
    if (relationNames.has(relationKey)) push(`O nome da rela\xE7\xE3o ${relation.name} est\xE1 duplicado.`, location);
    relationNames.add(relationKey);
    if (!REFERENCE_ACTIONS.includes(relation.onDelete) || !REFERENCE_ACTIONS.includes(relation.onUpdate)) push(`A rela\xE7\xE3o ${relation.name} possui uma a\xE7\xE3o referencial inv\xE1lida.`, location);
    if (!["one-to-one", "one-to-many"].includes(relation.kind)) push(`A rela\xE7\xE3o ${relation.name} possui uma cardinalidade inv\xE1lida.`, location);
    const fromTable = project.tables.find((table) => table.id === relation.fromTableId);
    const toTable = project.tables.find((table) => table.id === relation.toTableId);
    const from = fromTable && getColumn(fromTable, relation.fromColumnId);
    const to = toTable && getColumn(toTable, relation.toColumnId);
    if (!fromTable || !toTable || !from || !to) {
      push(`A rela\xE7\xE3o ${relation.name} aponta para uma tabela ou um campo removido.`, location);
      continue;
    }
    if (from.id === to.id && fromTable.id === toTable.id) push(`A rela\xE7\xE3o ${relation.name} conecta um campo a ele mesmo. Escolha outro campo para autorrefer\xEAncia.`, location);
    if (!getEffectiveUnique(project, toTable, to)) push(`${relation.name}: ${toTable.name}.${to.name} precisa ser uma chave prim\xE1ria simples ou \xFAnica.`, location);
    if (getSQLType(from, project.dialect) !== getSQLType(to, project.dialect)) push(`${relation.name}: os tipos de ${fromTable.name}.${from.name} e ${toTable.name}.${to.name} precisam ser compat\xEDveis.`, location);
    if ((relation.onDelete === "SET NULL" || relation.onUpdate === "SET NULL") && (!from.nullable || from.primaryKey)) push(`${relation.name}: SET NULL exige um campo de origem que aceite nulo.`, location);
    const pair = `${from.id}:${to.id}`;
    if (pairs.has(pair)) push(`Existe mais de uma rela\xE7\xE3o entre ${fromTable.name}.${from.name} e ${toTable.name}.${to.name}.`, location);
    pairs.add(pair);
    if (project.dialect === "mysql" && ["TEXT", "BLOB", "JSON"].includes(getType(from))) push(`${relation.name}: use um tipo index\xE1vel como VARCHAR na chave estrangeira do MySQL.`, location);
    if (project.dialect === "mysql" && getIndexWidth(fromTable, [from.id]) > 3072) push(`${relation.name}: a chave estrangeira excede o tamanho seguro para \xEDndice no MySQL.`, location);
  }
  if (project.relations.length > MAX_RELATIONS) push(`O projeto excede o limite de ${MAX_RELATIONS} rela\xE7\xF5es.`);
  return issues;
}
function getConstraintName(base, used) {
  let name = base.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 55) || "constraint";
  let suffix = 1;
  const prefix = name;
  while (used.has(getLowerName(name))) name = `${prefix}_${suffix++}`;
  used.add(getLowerName(name));
  return name;
}
function getSQLColumn(column, table, dialect) {
  const parts = [quoteIdentifier(column.name, dialect), getSQLType(column, dialect)];
  const sqliteIdentity = dialect === "sqlite" && column.autoIncrement;
  if (sqliteIdentity) parts.push("PRIMARY KEY AUTOINCREMENT");
  if (dialect === "postgresql" && column.autoIncrement) parts.push("GENERATED BY DEFAULT AS IDENTITY");
  if (!column.nullable || column.primaryKey) parts.push("NOT NULL");
  if (dialect === "mysql" && column.autoIncrement) parts.push("AUTO_INCREMENT");
  const defaultValue = getDefault(column, dialect);
  if (defaultValue !== void 0) parts.push("DEFAULT", defaultValue);
  if (dialect === "mysql" && column.comment) parts.push("COMMENT", quoteLiteral(column.comment, dialect));
  return `  ${parts.join(" ")}`;
}
function getForeignKeySQL(relation, project) {
  const fromTable = project.tables.find((table) => table.id === relation.fromTableId);
  const toTable = project.tables.find((table) => table.id === relation.toTableId);
  const from = getColumn(fromTable, relation.fromColumnId);
  const to = getColumn(toTable, relation.toColumnId);
  const quote = (name) => quoteIdentifier(name, project.dialect);
  return `CONSTRAINT ${quote(relation.name)} FOREIGN KEY (${quote(from.name)}) REFERENCES ${quote(toTable.name)} (${quote(to.name)}) ON DELETE ${relation.onDelete} ON UPDATE ${relation.onUpdate}`;
}
function generateSQL(project) {
  const errors = validateProject(project).filter((issue) => issue.severity === "error");
  if (errors.length) throw new Error(`Corrija ${errors.length} ${errors.length === 1 ? "erro" : "erros"} antes de gerar o SQL:
${errors.map((issue) => issue.message).join("\n")}`);
  const { dialect } = project;
  const quote = (name) => quoteIdentifier(name, dialect);
  const lines = [`-- ${project.name.replace(/[\r\n\u2028\u2029]/g, " ")} \xB7 Schema Studio`, `-- Banco: ${DIALECT_NAMES[dialect]}`, "-- Script de cria\xE7\xE3o. Execute em um banco vazio; este arquivo n\xE3o \xE9 uma migra\xE7\xE3o."];
  if (dialect === "sqlite") lines.push("-- UUID, datas e JSON s\xE3o armazenados como TEXT; booleanos como INTEGER.", "PRAGMA foreign_keys = ON;", "BEGIN;");
  if (dialect === "postgresql") lines.push("SET standard_conforming_strings = on;", "BEGIN;");
  if (dialect === "mysql") lines.push("-- Requer InnoDB; DDL no MySQL n\xE3o \xE9 revertido por uma transa\xE7\xE3o.", "SET NAMES utf8mb4;");
  const used = new Set(project.tables.flatMap((table) => [table.name, ...table.indexes.map((index) => index.name)]).concat(project.relations.map((relation) => relation.name)).map(getLowerName));
  const indexStatements = [];
  for (const table of project.tables) {
    lines.push("");
    if (table.comment) lines.push(...table.comment.split(/[\r\n\u2028\u2029]/).map((line) => `-- ${line}`));
    const definitions = table.columns.map((column) => getSQLColumn(column, table, dialect));
    const primary = getPrimaryColumns(table);
    if (primary.length && !(dialect === "sqlite" && primary.length === 1 && primary[0].autoIncrement)) {
      const prefix = dialect === "mysql" ? "" : `CONSTRAINT ${quote(getConstraintName(`pk_${table.name}`, used))} `;
      definitions.push(`  ${prefix}PRIMARY KEY (${primary.map((column) => quote(column.name)).join(", ")})`);
    }
    for (const column of table.columns) {
      const uniqueByRelation = project.relations.some((relation) => relation.kind === "one-to-one" && relation.fromTableId === table.id && relation.fromColumnId === column.id);
      const hasUniqueIndex = table.indexes.some((index) => index.unique && index.columns.length === 1 && index.columns[0] === column.id);
      const unique = (column.unique || uniqueByRelation) && !(primary.length === 1 && column.primaryKey) && !hasUniqueIndex;
      if (unique) definitions.push(`  CONSTRAINT ${quote(getConstraintName(`uq_${table.name}_${column.name}`, used))} UNIQUE (${quote(column.name)})`);
    }
    if (dialect === "sqlite") for (const relation of project.relations.filter((item) => item.fromTableId === table.id)) definitions.push(`  ${getForeignKeySQL(relation, project)}`);
    if (dialect === "mysql") for (const index of table.indexes) definitions.push(`  ${index.unique ? "UNIQUE " : ""}INDEX ${quote(index.name)} (${index.columns.map((id) => quote(getColumn(table, id).name)).join(", ")})`);
    const suffix = dialect === "mysql" ? ` ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci${table.comment ? ` COMMENT=${quoteLiteral(table.comment, dialect)}` : ""}` : "";
    lines.push(`CREATE TABLE ${quote(table.name)} (
${definitions.join(",\n")}
)${suffix};`);
    if (dialect !== "mysql") for (const index of table.indexes) indexStatements.push(`CREATE ${index.unique ? "UNIQUE " : ""}INDEX ${quote(index.name)} ON ${quote(table.name)} (${index.columns.map((id) => quote(getColumn(table, id).name)).join(", ")});`);
    const autoIndexedColumns = /* @__PURE__ */ new Set();
    for (const relation of project.relations.filter((item) => item.fromTableId === table.id)) {
      if (getIndexCoverage(table, relation.fromColumnId) || relation.kind === "one-to-one" || autoIndexedColumns.has(relation.fromColumnId)) continue;
      const column = getColumn(table, relation.fromColumnId);
      const name = getConstraintName(`idx_${table.name}_${column.name}`, used);
      indexStatements.push(`CREATE INDEX ${quote(name)} ON ${quote(table.name)} (${quote(column.name)});`);
      autoIndexedColumns.add(relation.fromColumnId);
    }
  }
  if (indexStatements.length) lines.push("", "-- \xCDndices", ...indexStatements);
  if (dialect !== "sqlite" && project.relations.length) {
    lines.push("", "-- Rela\xE7\xF5es adicionadas depois das tabelas para aceitar depend\xEAncias circulares.");
    for (const relation of project.relations) {
      const table = project.tables.find((item) => item.id === relation.fromTableId);
      lines.push(`ALTER TABLE ${quote(table.name)} ADD ${getForeignKeySQL(relation, project)};`);
    }
  }
  if (dialect === "postgresql") {
    const comments = project.tables.flatMap((table) => [
      ...table.comment ? [`COMMENT ON TABLE ${quote(table.name)} IS ${quoteLiteral(table.comment, dialect)};`] : [],
      ...table.columns.filter((column) => column.comment).map((column) => `COMMENT ON COLUMN ${quote(table.name)}.${quote(column.name)} IS ${quoteLiteral(column.comment, dialect)};`)
    ]);
    if (comments.length) lines.push("", "-- Documenta\xE7\xE3o", ...comments);
  }
  if (dialect !== "mysql") lines.push("", "COMMIT;");
  return `${lines.join("\n")}
`;
}
function getRecord(input, label) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error(`${label} precisa ser um objeto JSON.`);
  return input;
}
function getString(input, label, fallback = "", maxLength = 4e3) {
  if (input === void 0) return fallback;
  if (typeof input !== "string" || input.length > maxLength || input.includes("\0")) throw new Error(`${label} precisa ser um texto de at\xE9 ${maxLength} caracteres, sem caracteres nulos.`);
  return input;
}
function getBoolean(input, label, fallback = false) {
  if (input === void 0) return fallback;
  if (typeof input !== "boolean") throw new Error(`${label} precisa ser true ou false.`);
  return input;
}
function getList(input, label, limit, optional = false) {
  if (input === void 0 && optional) return [];
  if (!Array.isArray(input) || input.length > limit) throw new Error(`${label} precisa ser uma lista com at\xE9 ${limit} itens.`);
  return input;
}
function getCoordinate(input, fallback) {
  if (input === void 0) return fallback;
  if (typeof input !== "number" || !Number.isFinite(input) || Math.abs(input) > 1e5) throw new Error("As posi\xE7\xF5es das tabelas precisam ser n\xFAmeros entre -100000 e 100000.");
  return input;
}
function getRequiredName(input, label) {
  const name = getString(input, label, "", 160).trim();
  if (!name) throw new Error(`${label} \xE9 obrigat\xF3rio.`);
  return name;
}
function getEditableName(input, label) {
  if (typeof input !== "string") throw new Error(`${label} precisa ser uma propriedade de texto.`);
  return getString(input, label, "", 160);
}
function getId(input, label) {
  return input === void 0 ? createId() : getRequiredName(input, label);
}
function normalizeColumn(input) {
  const raw = getRecord(input, "Campo");
  const name = getEditableName(raw.name, "Nome do campo");
  const type = getString(raw.type, "Tipo do campo", "VARCHAR", 40).toUpperCase().trim();
  const normalizedType = TYPE_ALIASES[type] ?? type;
  if (!COLUMN_TYPES.includes(normalizedType)) throw new Error(`Tipo de campo n\xE3o suportado: ${type}.`);
  const primaryKey = getBoolean(raw.primaryKey, "Chave prim\xE1ria");
  return { id: getId(raw.id, "ID do campo"), name, type: normalizedType, length: getString(raw.length, "Tamanho do campo", normalizedType === "VARCHAR" ? "255" : "", 40), primaryKey, unique: getBoolean(raw.unique, "Unicidade"), nullable: getBoolean(raw.nullable, "Aceita nulo", false), autoIncrement: getBoolean(raw.autoIncrement, "Autoincremento"), defaultValue: getString(raw.defaultValue, "Valor padr\xE3o", "", 4e3), comment: getString(raw.comment, "Coment\xE1rio do campo") };
}
function normalizeIndex(input) {
  const raw = getRecord(input, "\xCDndice");
  return { id: getId(raw.id, "ID do \xEDndice"), name: getEditableName(raw.name, "Nome do \xEDndice"), columns: getList(raw.columns, "Campos do \xEDndice", MAX_COLUMNS).map((id) => getRequiredName(id, "ID de campo no \xEDndice")), unique: getBoolean(raw.unique, "\xCDndice \xFAnico") };
}
function normalizeTable(input, index) {
  const raw = getRecord(input, "Tabela");
  const color = getString(raw.color, "Cor da tabela", TABLE_COLORS[index % TABLE_COLORS.length], 30);
  if (!/^#[0-9a-f]{6}$/i.test(color)) throw new Error("A cor da tabela precisa ser hexadecimal, como #ed9365.");
  return { id: getId(raw.id, "ID da tabela"), name: getEditableName(raw.name, "Nome da tabela"), comment: getString(raw.comment, "Coment\xE1rio da tabela"), color, x: getCoordinate(raw.x, index % 3 * 390), y: getCoordinate(raw.y, Math.floor(index / 3) * 400), columns: getList(raw.columns, "Campos da tabela", MAX_COLUMNS).map(normalizeColumn), indexes: getList(raw.indexes, "\xCDndices da tabela", 80, true).map(normalizeIndex) };
}
function normalizeRelation(input) {
  const raw = getRecord(input, "Rela\xE7\xE3o");
  const onDelete = getString(raw.onDelete, "ON DELETE", "RESTRICT", 20).toUpperCase();
  const onUpdate = getString(raw.onUpdate, "ON UPDATE", "CASCADE", 20).toUpperCase();
  const kind = getString(raw.kind, "Cardinalidade", "one-to-many", 30);
  if (!REFERENCE_ACTIONS.includes(onDelete) || !REFERENCE_ACTIONS.includes(onUpdate)) throw new Error("A a\xE7\xE3o referencial deve ser NO ACTION, RESTRICT, CASCADE ou SET NULL.");
  if (kind !== "one-to-one" && kind !== "one-to-many") throw new Error("A cardinalidade deve ser one-to-one ou one-to-many.");
  return { id: getId(raw.id, "ID da rela\xE7\xE3o"), name: getEditableName(raw.name, "Nome da rela\xE7\xE3o"), fromTableId: getRequiredName(raw.fromTableId, "Tabela de origem"), fromColumnId: getRequiredName(raw.fromColumnId, "Campo de origem"), toTableId: getRequiredName(raw.toTableId, "Tabela de destino"), toColumnId: getRequiredName(raw.toColumnId, "Campo de destino"), onDelete, onUpdate, kind };
}
function normalizeProject(input) {
  const raw = getRecord(input, "Projeto");
  if (raw.version !== void 0 && raw.version !== 1) throw new Error("Vers\xE3o de projeto n\xE3o suportada. Use um projeto Schema Studio vers\xE3o 1.");
  const dialect = getString(raw.dialect, "Banco de dados", "postgresql", 20);
  if (!["postgresql", "mysql", "sqlite"].includes(dialect)) throw new Error("Banco de dados inv\xE1lido. Escolha postgresql, mysql ou sqlite.");
  const updatedAt = getString(raw.updatedAt, "Data da atualiza\xE7\xE3o", (/* @__PURE__ */ new Date()).toISOString(), 80);
  if (Number.isNaN(Date.parse(updatedAt))) throw new Error("A data de atualiza\xE7\xE3o do projeto \xE9 inv\xE1lida.");
  return { version: 1, id: getId(raw.id, "ID do projeto"), name: getString(raw.name, "Nome do projeto", "Meu projeto", 160).trim() || "Meu projeto", description: getString(raw.description, "Descri\xE7\xE3o do projeto", "", 16e3), dialect, tables: getList(raw.tables, "Tabelas do projeto", MAX_TABLES).map(normalizeTable), relations: getList(raw.relations, "Rela\xE7\xF5es do projeto", MAX_RELATIONS, true).map(normalizeRelation), updatedAt };
}
var markdownText = (value) => value.replaceAll("\\", "\\\\").replaceAll("|", "\\|").replace(/[\r\n]+/g, " ").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
var markdownCode = (value) => `\`${markdownText(value).replaceAll("`", "&#96;")}\``;
function markdownDefault(metadata) {
  if (metadata.defaultError) return `**Inv\xE1lido no modelo:** ${markdownCode(metadata.canonicalDefault)} \u2014 ${markdownText(metadata.defaultError)}`;
  return metadata.defaultSQL === void 0 ? "\u2014" : markdownCode(metadata.defaultSQL);
}
function exportProjectMarkdown(project) {
  const lines = [`# ${markdownText(project.name)}`, "", markdownText(project.description), "", `**Banco:** ${DIALECT_NAMES[project.dialect]}`, `**Estrutura:** ${project.tables.length} tabelas \xB7 ${project.relations.length} rela\xE7\xF5es`, "", 'Os tipos e padr\xF5es SQL abaixo correspondem ao banco selecionado. Valores padr\xE3o inv\xE1lidos s\xE3o preservados com a indica\xE7\xE3o "Inv\xE1lido no modelo".', ""];
  for (const table of project.tables) {
    lines.push(`## ${markdownCode(table.name)}`, "", markdownText(table.comment), "", "| Campo | Tipo | PK | \xDAnico | Nulo | Auto | Padr\xE3o SQL | Descri\xE7\xE3o |", "| --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const column of table.columns) {
      const metadata = getColumnSQLMetadata(column, project.dialect);
      lines.push(`| ${markdownCode(column.name)} | ${markdownCode(metadata.type)} | ${column.primaryKey ? "Sim" : ""} | ${getEffectiveUnique(project, table, column) ? "Sim" : ""} | ${column.nullable ? "Sim" : "N\xE3o"} | ${column.autoIncrement ? "Sim" : ""} | ${markdownDefault(metadata)} | ${markdownText(column.comment)} |`);
    }
    if (table.indexes.length) {
      lines.push("", "### \xCDndices", "", "| Nome | Campos | \xDAnico |", "| --- | --- | --- |");
      for (const index of table.indexes) lines.push(`| ${markdownCode(index.name)} | ${index.columns.map((id) => markdownCode(getColumn(table, id)?.name ?? "(campo ausente)")).join(", ")} | ${index.unique ? "Sim" : "N\xE3o"} |`);
    }
    lines.push("");
  }
  if (project.relations.length) {
    lines.push("## Relacionamentos", "", "| Nome | Origem (FK) | Destino | Cardinalidade | ON DELETE | ON UPDATE |", "| --- | --- | --- | --- | --- | --- |");
    for (const relation of project.relations) {
      const from = project.tables.find((table) => table.id === relation.fromTableId);
      const to = project.tables.find((table) => table.id === relation.toTableId);
      lines.push(`| ${markdownCode(relation.name)} | ${markdownCode(`${from?.name ?? "? "}.${from ? getColumn(from, relation.fromColumnId)?.name ?? "?" : "?"}`)} | ${markdownCode(`${to?.name ?? "?"}.${to ? getColumn(to, relation.toColumnId)?.name ?? "?" : "?"}`)} | ${relation.kind === "one-to-one" ? "1:1" : "N:1"} | ${relation.onDelete} | ${relation.onUpdate} |`);
    }
  }
  lines.push("", "---", "", "Exportado pelo Schema Studio. Uma rela\xE7\xE3o N:N \xE9 modelada com tabela intermedi\xE1ria. As rela\xE7\xF5es do editor usam uma coluna por chave estrangeira.");
  return `${lines.join("\n")}
`;
}
function getDemoTable(name, comment, color, x, y, fields) {
  return { id: `table_${name}`, name, comment, color, x, y, indexes: [], columns: fields.map(([fieldName, type, overrides]) => createColumn(fieldName, { id: `${name}_${fieldName}`, ...type ? { type, length: type === "VARCHAR" ? "255" : "" } : {}, ...overrides })) };
}
function getDemoRelation(from, column, to, onDelete = "CASCADE", kind = "one-to-many") {
  return { id: `relation_${from}_${column}`, name: `fk_${from}_${column}`, fromTableId: `table_${from}`, fromColumnId: `${from}_${column}`, toTableId: `table_${to}`, toColumnId: `${to}_id`, onDelete, onUpdate: "CASCADE", kind };
}
var ID = ["id"];
var CREATED = ["created_at", "TIMESTAMP", { defaultValue: "CURRENT_TIMESTAMP" }];
var fk = (name, nullable = false) => [name, "UUID", { nullable }];
var field = (name, type = "VARCHAR", overrides = {}) => [name, type, overrides];
function getMusicSchema() {
  const tables = [
    getDemoTable("users", "Pessoas que criam e organizam suas playlists.", TABLE_COLORS[0], 20, 20, [ID, field("name"), field("email", "VARCHAR", { unique: true }), field("avatar_url", "TEXT", { nullable: true }), CREATED]),
    getDemoTable("playlists", "Cole\xE7\xF5es de m\xFAsicas criadas pelos usu\xE1rios.", TABLE_COLORS[1], 420, 20, [ID, fk("user_id"), field("name"), field("description", "TEXT", { nullable: true }), field("is_public", "BOOLEAN", { defaultValue: "true" }), CREATED]),
    getDemoTable("playlist_tracks", "Tabela intermedi\xE1ria que organiza as m\xFAsicas de cada playlist.", TABLE_COLORS[2], 820, 20, [fk("playlist_id"), fk("track_id"), field("position", "INTEGER", { defaultValue: "0" }), field("added_at", "TIMESTAMP", { defaultValue: "CURRENT_TIMESTAMP" })]),
    getDemoTable("artists", "Artistas respons\xE1veis pelos \xE1lbuns e pelas faixas.", TABLE_COLORS[4], 20, 410, [ID, field("name"), field("bio", "TEXT", { nullable: true }), field("image_url", "TEXT", { nullable: true })]),
    getDemoTable("albums", "\xC1lbuns publicados por cada artista.", TABLE_COLORS[3], 420, 420, [ID, fk("artist_id"), field("title"), field("release_date", "DATE", { nullable: true }), field("cover_url", "TEXT", { nullable: true })]),
    getDemoTable("tracks", "Cat\xE1logo de m\xFAsicas dispon\xEDveis.", TABLE_COLORS[5], 820, 380, [ID, fk("album_id"), fk("artist_id"), field("title"), field("duration_seconds", "INTEGER"), field("audio_url", "TEXT"), CREATED])
  ];
  tables[2].columns[0].primaryKey = true;
  tables[2].columns[1].primaryKey = true;
  tables[2].indexes = [{ id: "index_playlist_tracks_order", name: "uq_playlist_tracks_position", columns: ["playlist_tracks_playlist_id", "playlist_tracks_position"], unique: true }];
  return { name: "Musicbox", description: "Uma plataforma de m\xFAsica com usu\xE1rios, playlists, artistas, \xE1lbuns e faixas. Cada usu\xE1rio cria playlists e organiza suas m\xFAsicas favoritas.", tables, relations: [getDemoRelation("playlists", "user_id", "users"), getDemoRelation("playlist_tracks", "playlist_id", "playlists"), getDemoRelation("playlist_tracks", "track_id", "tracks"), getDemoRelation("albums", "artist_id", "artists", "RESTRICT"), getDemoRelation("tracks", "album_id", "albums", "RESTRICT"), getDemoRelation("tracks", "artist_id", "artists", "RESTRICT")] };
}
function getCommerceSchema() {
  return { name: "Mercado", description: "Loja virtual com clientes, produtos, categorias, pedidos e pagamentos.", tables: [
    getDemoTable("customers", "Clientes da loja.", TABLE_COLORS[0], 20, 20, [ID, field("name"), field("email", "VARCHAR", { unique: true }), CREATED]),
    getDemoTable("orders", "Pedidos realizados pelos clientes.", TABLE_COLORS[1], 420, 20, [ID, fk("customer_id"), field("status", "VARCHAR", { length: "30", defaultValue: "pending" }), field("total", "DECIMAL", { length: "12,2", defaultValue: "0" }), CREATED]),
    getDemoTable("order_items", "Produtos e pre\xE7os registrados no momento da compra.", TABLE_COLORS[2], 820, 20, [ID, fk("order_id"), fk("product_id"), field("quantity", "INTEGER", { defaultValue: "1" }), field("unit_price", "DECIMAL", { length: "12,2" })]),
    getDemoTable("categories", "Categorias do cat\xE1logo.", TABLE_COLORS[4], 20, 390, [ID, field("name"), field("slug", "VARCHAR", { unique: true })]),
    getDemoTable("products", "Produtos dispon\xEDveis no cat\xE1logo.", TABLE_COLORS[3], 420, 390, [ID, fk("category_id", true), field("name"), field("sku", "VARCHAR", { length: "80", unique: true }), field("price", "DECIMAL", { length: "12,2" }), field("stock", "INTEGER", { defaultValue: "0" })]),
    getDemoTable("payments", "Tentativas e confirma\xE7\xF5es de pagamento.", TABLE_COLORS[5], 820, 390, [ID, fk("order_id"), field("amount", "DECIMAL", { length: "12,2" }), field("status", "VARCHAR", { length: "30", defaultValue: "pending" }), field("paid_at", "TIMESTAMP", { nullable: true })])
  ], relations: [getDemoRelation("orders", "customer_id", "customers", "RESTRICT"), getDemoRelation("order_items", "order_id", "orders"), getDemoRelation("order_items", "product_id", "products", "RESTRICT"), getDemoRelation("products", "category_id", "categories", "SET NULL"), getDemoRelation("payments", "order_id", "orders", "RESTRICT")] };
}
function getSaaSSchema() {
  const tables = [
    getDemoTable("users", "Pessoas com acesso \xE0 plataforma.", TABLE_COLORS[0], 20, 20, [ID, field("name"), field("email", "VARCHAR", { unique: true }), CREATED]),
    getDemoTable("memberships", "Participa\xE7\xF5es dos usu\xE1rios em organiza\xE7\xF5es.", TABLE_COLORS[1], 420, 20, [ID, fk("user_id"), fk("organization_id"), field("role", "VARCHAR", { length: "30", defaultValue: "member" }), CREATED]),
    getDemoTable("organizations", "Espa\xE7os de trabalho independentes.", TABLE_COLORS[2], 820, 20, [ID, field("name"), field("slug", "VARCHAR", { unique: true }), CREATED]),
    getDemoTable("projects", "Projetos das organiza\xE7\xF5es.", TABLE_COLORS[4], 20, 410, [ID, fk("organization_id"), field("name"), field("description", "TEXT", { nullable: true }), CREATED]),
    getDemoTable("tasks", "Tarefas e respons\xE1veis de cada projeto.", TABLE_COLORS[3], 420, 410, [ID, fk("project_id"), fk("assignee_id", true), field("title"), field("status", "VARCHAR", { length: "30", defaultValue: "todo" }), field("due_date", "DATE", { nullable: true }), CREATED]),
    getDemoTable("subscriptions", "Plano e situa\xE7\xE3o da assinatura de cada organiza\xE7\xE3o.", TABLE_COLORS[5], 820, 410, [ID, fk("organization_id"), field("plan", "VARCHAR", { length: "30", defaultValue: "free" }), field("status", "VARCHAR", { length: "30", defaultValue: "active" }), field("renewal_at", "TIMESTAMP", { nullable: true })])
  ];
  tables[1].indexes = [{ id: "index_membership_pair", name: "uq_memberships_user_org", columns: ["memberships_user_id", "memberships_organization_id"], unique: true }];
  return { name: "Workspace", description: "SaaS com organiza\xE7\xF5es, equipes, projetos, tarefas e assinaturas.", tables, relations: [getDemoRelation("memberships", "user_id", "users"), getDemoRelation("memberships", "organization_id", "organizations"), getDemoRelation("projects", "organization_id", "organizations"), getDemoRelation("tasks", "project_id", "projects"), getDemoRelation("tasks", "assignee_id", "users", "SET NULL"), getDemoRelation("subscriptions", "organization_id", "organizations", "CASCADE", "one-to-one")] };
}
function createDemoProject(template = "music") {
  const schema = template === "music" ? getMusicSchema() : template === "commerce" ? getCommerceSchema() : template === "saas" ? getSaaSSchema() : { name: "Novo projeto", description: "", tables: [], relations: [] };
  return { version: 1, id: `project_${template}`, dialect: "postgresql", updatedAt: (/* @__PURE__ */ new Date()).toISOString(), ...schema };
}

// tests/schema-engine.test.ts
var { createColumn: createColumn2, createDemoProject: createDemoProject2, createId: createId2, createTable: createTable2, exportProjectMarkdown: exportProjectMarkdown2, generateSQL: generateSQL2, getColumnSQLMetadata: getColumnSQLMetadata2, normalizeProject: normalizeProject2, validateProject: validateProject2 } = schema_engine_exports;
function getProject(dialect = "sqlite") {
  const project = createDemoProject2("blank");
  project.dialect = dialect;
  return project;
}
function getErrors(project) {
  return validateProject2(project).filter((issue) => issue.severity === "error").map((issue) => issue.message);
}
function runSQLite(sql, statements = "") {
  const python = [
    "import sqlite3,json,sys",
    "payload=json.load(sys.stdin)",
    'connection=sqlite3.connect(":memory:")',
    'connection.execute("PRAGMA foreign_keys = ON")',
    'connection.executescript(payload["sql"])',
    'exec(payload["statements"])',
    'print("OK")'
  ].join("\n");
  const result = spawnSync("python3", ["-c", python], { input: JSON.stringify({ sql, statements }), encoding: "utf8" });
  assert.equal(result.status, 0, `SQLite failure:
${result.stderr}
SQL:
${sql}`);
  return result.stdout;
}
function getRelation(project, overrides = {}) {
  const from = project.tables[1];
  const to = project.tables[0];
  return { id: createId2(), name: "fk_child_parent", fromTableId: from.id, fromColumnId: from.columns[1].id, toTableId: to.id, toColumnId: to.columns[0].id, kind: "one-to-many", onDelete: "CASCADE", onUpdate: "CASCADE", ...overrides };
}
test("all templates produce valid creation SQL for all three dialects", () => {
  const templates = ["music", "commerce", "saas"];
  const dialects = ["postgresql", "mysql", "sqlite"];
  for (const template of templates) for (const dialect of dialects) {
    const project = createDemoProject2(template);
    project.dialect = dialect;
    assert.deepEqual(getErrors(project), [], `${template}/${dialect}`);
    const sql = generateSQL2(project);
    assert.equal((sql.match(/CREATE TABLE/g) ?? []).length, 6);
    assert.ok(sql.includes("FOREIGN KEY"));
    if (dialect === "sqlite") runSQLite(sql);
  }
});
test("SQLite music schema enforces foreign keys, composite keys, unique order and cascade/restrict", () => {
  const project = createDemoProject2("music");
  project.dialect = "sqlite";
  const statements = `
def rejects(sql, args=()):
    try:
        connection.execute(sql, args)
    except sqlite3.IntegrityError:
        return
    raise AssertionError("Expected integrity rejection: " + sql)
connection.execute("INSERT INTO users(name,email) VALUES ('Felipe','dev@example.test')")
user_id = connection.execute("SELECT id FROM users").fetchone()[0]
assert len(user_id) == 36 and user_id[14] == '4'
connection.execute("INSERT INTO playlists(id,user_id,name) VALUES ('playlist',?,'Favoritas')",(user_id,))
connection.execute("INSERT INTO artists(id,name) VALUES ('artist','Artista')")
connection.execute("INSERT INTO albums(id,artist_id,title) VALUES ('album','artist','\xC1lbum')")
connection.execute("INSERT INTO tracks(id,album_id,artist_id,title,duration_seconds,audio_url) VALUES ('track','album','artist','M\xFAsica',200,'/music.mp3')")
connection.execute("INSERT INTO tracks(id,album_id,artist_id,title,duration_seconds,audio_url) VALUES ('track2','album','artist','Outra',180,'/music2.mp3')")
connection.execute("INSERT INTO playlist_tracks(playlist_id,track_id,position) VALUES ('playlist','track',1)")
rejects("INSERT INTO playlist_tracks(playlist_id,track_id,position) VALUES ('playlist','track',2)")
rejects("INSERT INTO playlist_tracks(playlist_id,track_id,position) VALUES ('playlist','track2',1)")
rejects("INSERT INTO playlists(user_id,name) VALUES ('missing','Inv\xE1lida')")
rejects("DELETE FROM artists WHERE id='artist'")
connection.execute("DELETE FROM users WHERE id=?",(user_id,))
assert connection.execute("SELECT count(*) FROM playlists").fetchone()[0] == 0
assert connection.execute("SELECT count(*) FROM playlist_tracks").fetchone()[0] == 0
assert connection.execute("SELECT count(*) FROM tracks").fetchone()[0] == 2
assert connection.execute("PRAGMA foreign_key_check").fetchall() == []
`;
  assert.match(runSQLite(generateSQL2(project), statements), /OK/);
});
test("one-to-one relation creates a uniqueness constraint without requiring a UI checkbox", () => {
  const project = createDemoProject2("saas");
  project.dialect = "sqlite";
  runSQLite(generateSQL2(project), `
connection.execute("INSERT INTO organizations(id,name,slug) VALUES ('org','Equipe','equipe')")
connection.execute("INSERT INTO subscriptions(organization_id) VALUES ('org')")
try:
    connection.execute("INSERT INTO subscriptions(organization_id) VALUES ('org')")
except sqlite3.IntegrityError:
    pass
else:
    raise AssertionError('one-to-one uniqueness missing')
`);
});
test("SET NULL has a real effect for nullable foreign keys", () => {
  const project = createDemoProject2("commerce");
  project.dialect = "sqlite";
  runSQLite(generateSQL2(project), `
connection.execute("INSERT INTO categories(id,name,slug) VALUES ('category','Categoria','categoria')")
connection.execute("INSERT INTO products(id,category_id,name,sku,price) VALUES ('product','category','Produto','SKU',12.34)")
connection.execute("DELETE FROM categories WHERE id='category'")
assert connection.execute("SELECT category_id FROM products").fetchone()[0] is None
`);
});
test("unsafe reference targets, incompatible types and SET NULL requirements block SQL", () => {
  const project = createDemoProject2("music");
  const relation = project.relations[0];
  const child = project.tables.find((table) => table.id === relation.fromTableId);
  const column = child.columns.find((item) => item.id === relation.fromColumnId);
  relation.onDelete = "SET NULL";
  column.type = "INTEGER";
  assert.ok(getErrors(project).some((error) => error.includes("SET NULL")));
  assert.ok(getErrors(project).some((error) => error.includes("compat\xEDveis")));
  assert.throws(() => generateSQL2(project), /Corrija/);
  const parent = project.tables.find((table) => table.id === relation.toTableId);
  relation.toColumnId = parent.columns.find((item) => item.name === "name").id;
  assert.ok(getErrors(project).some((error) => error.includes("chave prim\xE1ria simples ou \xFAnica")));
});
test("a member of a composite primary key is not independently unique", () => {
  const project = getProject("postgresql");
  project.tables = [createTable2("parent"), createTable2("child")];
  project.tables[0].columns.push(createColumn2("tenant_id", { type: "UUID", length: "", primaryKey: true }));
  project.tables[1].columns[1] = createColumn2("parent_id", { type: "UUID", length: "" });
  project.relations = [getRelation(project)];
  assert.ok(getErrors(project).some((error) => error.includes("chave prim\xE1ria simples ou \xFAnica")));
  project.tables[0].columns[0].unique = true;
  assert.deepEqual(getErrors(project), []);
});
test("autoincrement is translated correctly and SQLite actually allocates IDs", () => {
  const project = getProject();
  const id = createColumn2("id", { type: "BIGINT", length: "", autoIncrement: true, defaultValue: "" });
  project.tables = [{ ...createTable2("items"), columns: [id, createColumn2("name")] }];
  assert.deepEqual(getErrors(project), []);
  runSQLite(generateSQL2(project), `
connection.execute("INSERT INTO items(name) VALUES ('A'),('B')")
assert connection.execute("SELECT id FROM items ORDER BY id").fetchall() == [(1,), (2,)]
`);
  project.dialect = "mysql";
  assert.match(generateSQL2(project), /`id` BIGINT NOT NULL AUTO_INCREMENT/);
  project.dialect = "postgresql";
  assert.match(generateSQL2(project), /BIGINT GENERATED BY DEFAULT AS IDENTITY/);
  id.defaultValue = "1";
  assert.ok(getErrors(project).some((error) => error.includes("remova o valor padr\xE3o")));
});
test("MySQL creates an identity index inside CREATE TABLE before it is required", () => {
  const project = getProject("mysql");
  const id = createColumn2("counter", { type: "INTEGER", length: "", autoIncrement: true });
  const table = { ...createTable2("events"), columns: [id] };
  table.indexes = [{ id: createId2(), name: "idx_events_counter", columns: [id.id], unique: false }];
  project.tables = [table];
  assert.deepEqual(getErrors(project), []);
  const sql = generateSQL2(project);
  assert.match(sql, /AUTO_INCREMENT,\n  INDEX `idx_events_counter`/);
});
test("SQLite rejects invalid composite autoincrement configurations", () => {
  const project = getProject();
  const table = createTable2("items");
  table.columns[0] = createColumn2("id", { type: "INTEGER", autoIncrement: true, defaultValue: "" });
  table.columns[1].primaryKey = true;
  project.tables = [table];
  assert.ok(getErrors(project).some((error) => error.includes("chave prim\xE1ria simples")));
});
test("circular dependencies are added after CREATE TABLE on PostgreSQL and MySQL", () => {
  const project = getProject("postgresql");
  project.tables = [createTable2("parents"), createTable2("children")];
  project.tables[0].columns[1] = createColumn2("child_id", { type: "UUID", length: "", nullable: true });
  project.tables[1].columns[1] = createColumn2("parent_id", { type: "UUID", length: "", nullable: true });
  project.relations = [getRelation(project), { ...getRelation(project), id: createId2(), name: "fk_parent_child", fromTableId: project.tables[0].id, fromColumnId: project.tables[0].columns[1].id, toTableId: project.tables[1].id, toColumnId: project.tables[1].columns[0].id }];
  for (const dialect of ["postgresql", "mysql"]) {
    project.dialect = dialect;
    const sql = generateSQL2(project);
    assert.ok(sql.indexOf("ALTER TABLE") > sql.lastIndexOf("CREATE TABLE"));
  }
  project.dialect = "sqlite";
  runSQLite(generateSQL2(project));
});
test("quoted identifiers and default text cannot escape into SQL statements", () => {
  const project = getProject();
  const hostile = "x'); DROP TABLE sentinel; --";
  const table = createTable2('table"; DROP TABLE sentinel; --');
  table.comment = "Ol\xE1\nDROP TABLE sentinel;";
  table.columns = [createColumn2("id", { type: "INTEGER", autoIncrement: true, defaultValue: "" }), createColumn2("value", { defaultValue: hostile })];
  project.tables = [table];
  const sql = generateSQL2(project);
  runSQLite(`CREATE TABLE sentinel(id INTEGER);
${sql}`, `
table_name = 'table"; DROP TABLE sentinel; --'
quoted = '"' + table_name.replace('"','""') + '"'
connection.execute('INSERT INTO ' + quoted + ' DEFAULT VALUES')
assert connection.execute('SELECT value FROM ' + quoted).fetchone()[0] == "x'); DROP TABLE sentinel; --"
assert connection.execute("SELECT count(*) FROM sentinel").fetchone()[0] == 0
`);
});
test("unsupported expressions are not evaluated as arbitrary numeric SQL defaults", () => {
  const project = getProject();
  const table = createTable2("items");
  table.columns.push(createColumn2("amount", { type: "DECIMAL", length: "10,2", defaultValue: "0); DROP TABLE items; --" }));
  project.tables = [table];
  assert.ok(getErrors(project).some((error) => error.includes("n\xFAmero v\xE1lido")));
  assert.throws(() => generateSQL2(project), /Corrija/);
});
test("defaults are type-aware and zero/false do not disappear", () => {
  const project = getProject();
  project.tables = [{ ...createTable2("defaults"), columns: [createColumn2("id"), createColumn2("active", { type: "BOOLEAN", length: "", defaultValue: "false" }), createColumn2("count", { type: "INTEGER", length: "", defaultValue: "0" }), createColumn2("data", { type: "JSON", length: "", defaultValue: '{"ok":true}' })] }];
  runSQLite(generateSQL2(project), `
connection.execute('INSERT INTO defaults DEFAULT VALUES')
row = connection.execute('SELECT active,count,data FROM defaults').fetchone()
assert row == (0, 0, '{"ok":true}')
`);
  project.tables[0].columns[1].defaultValue = "perhaps";
  assert.ok(getErrors(project).some((error) => error.includes("BOOLEAN")));
});
test("normalization preserves data and rejects malformed or oversized imports", () => {
  const original = createDemoProject2("music");
  assert.deepEqual(normalizeProject2(JSON.parse(JSON.stringify(original))), original);
  assert.throws(() => normalizeProject2({ tables: "not-an-array" }), /lista/);
  assert.throws(() => normalizeProject2({ version: 9, tables: [] }), /Versão/);
  assert.throws(() => normalizeProject2({ tables: new Array(121).fill({}) }), /120/);
  assert.throws(() => normalizeProject2({ ...original, tables: [{ ...original.tables[0], columns: [{ ...original.tables[0].columns[0], primaryKey: "true" }] }] }), /true ou false/);
  assert.throws(() => normalizeProject2({ ...original, tables: [{ ...original.tables[0], x: Infinity }] }), /posições/);
  assert.throws(() => normalizeProject2({ ...original, tables: [{ ...original.tables[0], color: "url(javascript:evil)" }] }), /hexadecimal/);
});
test("normalization handles portable aliases and missing optional properties", () => {
  const result = normalizeProject2({ tables: [{ name: "events", columns: [{ name: "number", type: "INT" }] }] });
  assert.equal(result.tables[0].columns[0].type, "INTEGER");
  assert.equal(result.tables[0].columns[0].nullable, false);
  assert.deepEqual(result.tables[0].indexes, []);
  assert.deepEqual(result.relations, []);
});
test("normalization preserves temporarily empty editable names for autosaved drafts", () => {
  const draft = createDemoProject2("music");
  draft.tables[0].name = "";
  draft.tables[0].columns[0].name = "";
  draft.tables[2].indexes[0].name = "";
  draft.relations[0].name = "";
  draft.tables[1].columns[1].name = " user_id ";
  const reloaded = normalizeProject2(JSON.parse(JSON.stringify(draft)));
  assert.deepEqual(reloaded, draft);
  const errors = getErrors(reloaded);
  assert.equal(errors.filter((error) => error.includes("O nome n\xE3o pode ficar vazio")).length, 4);
  assert.ok(errors.some((error) => error.includes("Remova os espa\xE7os")));
  assert.throws(() => generateSQL2(reloaded), /Corrija/);
});
test("normalization requires name properties and nonempty internal IDs and references", () => {
  const original = createDemoProject2("music");
  const missingName = structuredClone(original);
  delete missingName.tables[0].name;
  assert.throws(() => normalizeProject2(missingName), /Nome da tabela precisa ser uma propriedade de texto/);
  for (const name of [null, 42, false]) {
    const draft = structuredClone(original);
    draft.tables[0].columns[0].name = name;
    assert.throws(() => normalizeProject2(draft), /Nome do campo precisa ser uma propriedade de texto/);
  }
  const emptyId = structuredClone(original);
  emptyId.tables[0].id = "";
  assert.throws(() => normalizeProject2(emptyId), /ID da tabela é obrigatório/);
  const emptyReference = structuredClone(original);
  emptyReference.relations[0].fromColumnId = " ";
  assert.throws(() => normalizeProject2(emptyReference), /Campo de origem é obrigatório/);
  const emptyIndexReference = structuredClone(original);
  emptyIndexReference.tables[2].indexes[0].columns[0] = "";
  assert.throws(() => normalizeProject2(emptyIndexReference), /ID de campo no índice é obrigatório/);
});
test("removed columns, duplicate names and duplicate IDs are detected", () => {
  const project = createDemoProject2("music");
  const table = project.tables[0];
  table.columns.push({ ...table.columns[0] });
  project.tables[2].indexes[0].columns.push("missing-column");
  project.relations[0].toColumnId = "deleted-column";
  const errors = getErrors(project);
  assert.ok(errors.some((error) => error.includes("Identificador interno")));
  assert.ok(errors.some((error) => error.includes("duplicado")));
  assert.ok(errors.some((error) => error.includes("campo removido")));
});
test("generated constraint names do not collide with explicit index names", () => {
  const project = getProject("postgresql");
  const table = createTable2("items");
  table.indexes = [{ id: createId2(), name: "pk_items", columns: [table.columns[1].id], unique: false }];
  project.tables = [table];
  const sql = generateSQL2(project);
  assert.match(sql, /CONSTRAINT "pk_items_1" PRIMARY KEY/);
  assert.match(sql, /CREATE INDEX "pk_items"/);
});
test("MySQL detects unsupported indexing of text and excessive UTF-8 key sizes", () => {
  const project = getProject("mysql");
  const table = createTable2("items");
  table.columns.push(createColumn2("description", { type: "TEXT", length: "", unique: true }));
  table.columns.push(createColumn2("long_key", { type: "VARCHAR", length: "1000", unique: true }));
  project.tables = [table];
  const errors = getErrors(project);
  assert.ok(errors.some((error) => error.includes("tipo n\xE3o pode ser usado")));
  assert.ok(errors.some((error) => error.includes("3072")));
});
test("Markdown export includes tables, indexes, relationship policies and escaped pipe content", () => {
  const project = createDemoProject2("music");
  project.tables[0].columns[1].comment = "Nome | completo";
  const markdown = exportProjectMarkdown2(project);
  assert.ok(markdown.includes("| Campo | Tipo |"));
  assert.ok(markdown.includes("Nome \\| completo"));
  assert.ok(markdown.includes("uq_playlist_tracks_position"));
  assert.ok(markdown.includes("ON DELETE"));
  assert.ok(markdown.includes("N:N"));
});
test("Markdown documents the SQL dialect default alongside its mapped type", () => {
  const cases = [
    { dialect: "mysql", type: "UUID", canonical: "gen_random_uuid()", sqlType: "CHAR(36)", sqlDefault: "(UUID())" },
    { dialect: "postgresql", type: "UUID", canonical: "UUID()", sqlType: "UUID", sqlDefault: "gen_random_uuid()" },
    { dialect: "sqlite", type: "BOOLEAN", canonical: "false", sqlType: "INTEGER", sqlDefault: "0" },
    { dialect: "postgresql", type: "BOOLEAN", canonical: "0", sqlType: "BOOLEAN", sqlDefault: "FALSE" },
    { dialect: "mysql", type: "DATE", canonical: "CURRENT_DATE", sqlType: "DATE", sqlDefault: "(CURRENT_DATE)" },
    { dialect: "mysql", type: "TIMESTAMPTZ", canonical: "NOW()", sqlType: "TIMESTAMP", sqlDefault: "CURRENT_TIMESTAMP" },
    { dialect: "mysql", type: "JSON", canonical: '{"ok":true}', sqlType: "JSON", sqlDefault: `('{"ok":true}')` },
    { dialect: "postgresql", type: "JSON", canonical: '{"ok":true}', sqlType: "JSONB", sqlDefault: `'{"ok":true}'` },
    { dialect: "mysql", type: "TEXT", canonical: "O'Brien", sqlType: "TEXT", sqlDefault: "('O''Brien')" },
    { dialect: "sqlite", type: "INTEGER", canonical: "0", sqlType: "INTEGER", sqlDefault: "0" }
  ];
  for (const item of cases) {
    const project = getProject(item.dialect);
    const column = createColumn2("value", { type: item.type, length: "", defaultValue: item.canonical });
    project.tables = [{ ...createTable2("documented_defaults"), columns: [createColumn2("id"), column] }];
    const before = JSON.stringify(project);
    const metadata = getColumnSQLMetadata2(column, item.dialect);
    assert.deepEqual(metadata, { type: item.sqlType, defaultSQL: item.sqlDefault, canonicalDefault: item.canonical });
    const markdown = exportProjectMarkdown2(project);
    const row = markdown.split("\n").find((line) => line.startsWith("| `value` | "));
    assert.ok(row, `${item.dialect}/${item.type}: documenta\xE7\xE3o do campo ausente`);
    const cells = row.split(" | ");
    assert.equal(cells[1], `\`${item.sqlType}\``, `${item.dialect}/${item.type}: tipo`);
    assert.equal(cells[6], `\`${item.sqlDefault}\``, `${item.dialect}/${item.type}: padr\xE3o`);
    assert.match(markdown, /Padrão SQL/);
    const quote = item.dialect === "mysql" ? "`" : '"';
    assert.ok(generateSQL2(project).includes(`${quote}value${quote} ${item.sqlType} NOT NULL DEFAULT ${item.sqlDefault}`));
    assert.equal(JSON.stringify(project), before, "Documentar n\xE3o deve reescrever o valor can\xF4nico do modelo.");
  }
});
test("SQLite UUID documentation contains the executable expression and missing defaults remain absent", () => {
  const project = getProject("sqlite");
  project.tables = [createTable2("items")];
  const id = project.tables[0].columns[0];
  const metadata = getColumnSQLMetadata2(id, "sqlite");
  assert.equal(metadata.type, "TEXT");
  assert.equal(metadata.canonicalDefault, "gen_random_uuid()");
  assert.match(metadata.defaultSQL, /lower\(hex\(randomblob\(4\)\)\)/);
  assert.ok(generateSQL2(project).includes(`DEFAULT ${metadata.defaultSQL}`));
  const markdown = exportProjectMarkdown2(project);
  const row = markdown.split("\n").find((line) => line.startsWith("| `id` | "));
  assert.match(row, /\| `TEXT` \|/);
  assert.match(row, /randomblob\(4\)/);
  assert.ok(row.includes("\\|\\|"), "O operador de concatena\xE7\xE3o deve ser escapado dentro da tabela Markdown.");
  assert.equal(row.includes("gen_random_uuid()"), false);
  const noDefault = createColumn2("optional_value", { defaultValue: "" });
  project.tables[0].columns.push(noDefault);
  assert.equal(getColumnSQLMetadata2(noDefault, "sqlite").defaultSQL, void 0);
  const emptyRow = exportProjectMarkdown2(project).split("\n").find((line) => line.startsWith("| `optional_value` | "));
  assert.equal(emptyRow.split(" | ")[6], "\u2014");
});
test("invalid draft defaults remain visible and escaped without being presented as SQL", () => {
  const project = getProject("mysql");
  const rawDefault = "inv\xE1lido | <script>1</script>";
  const column = createColumn2("amount", { type: "DECIMAL", length: "10,2", defaultValue: rawDefault });
  project.tables = [{ ...createTable2("drafts"), columns: [createColumn2("id"), column] }];
  const metadata = getColumnSQLMetadata2(column, "mysql");
  assert.equal(metadata.defaultSQL, void 0);
  assert.equal(metadata.canonicalDefault, rawDefault);
  assert.match(metadata.defaultError, /número válido/);
  const markdown = exportProjectMarkdown2(project);
  assert.ok(markdown.includes("**Inv\xE1lido no modelo:** `inv\xE1lido \\| &lt;script&gt;1&lt;/script&gt;`"));
  assert.match(markdown, /número válido/);
  assert.equal(markdown.includes("<script>"), false);
  assert.equal(column.defaultValue, rawDefault);
  assert.throws(() => generateSQL2(project), /número válido/);
});
test("an empty project cannot export SQL and a missing PK is an explicit warning", () => {
  const project = getProject();
  assert.throws(() => generateSQL2(project), /pelo menos uma tabela/);
  project.tables = [{ ...createTable2("logs"), columns: [createColumn2("message", { type: "TEXT", length: "" })] }];
  assert.deepEqual(getErrors(project), []);
  assert.ok(validateProject2(project).some((issue) => issue.severity === "warning" && issue.message.includes("chave prim\xE1ria")));
});
