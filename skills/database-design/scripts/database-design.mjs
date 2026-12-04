// source/cli.ts
import { constants } from "node:fs";
import { copyFile, link, lstat, mkdir, mkdtemp, open, realpath, rename, rm, rmdir, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// source/schema-engine.ts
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

// source/cli.ts
var SKILL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
var TEMPLATE = join(SKILL_ROOT, "assets", "schema-studio.html");
var MARKER = '<script id="schema-embedded-project" type="application/json">null</script>';
var MARKER_ID = "schema-embedded-project";
var MAX_JSON_BYTES = 2 * 1024 * 1024;
var MAX_HTML_BYTES = 8 * 1024 * 1024;
var UNKNOWN_DATE = "1970-01-01T00:00:00.000Z";
var DIALECTS = ["postgresql", "mysql", "sqlite"];
var HELP = `Database Design \u2014 CLI local, sem depend\xEAncias de execu\xE7\xE3o

Uso:
  node scripts/database-design.mjs doctor
  node scripts/database-design.mjs validate --schema arquivo.json [--report relat\xF3rio.json]
  node scripts/database-design.mjs build --schema arquivo.json --out pasta [--dialect postgresql|mysql|sqlite] [--overwrite]
  node scripts/database-design.mjs sql --schema arquivo.json --out cria\xE7\xE3o.sql [--dialect postgresql|mysql|sqlite] [--overwrite]
  node scripts/database-design.mjs extract --html diagrama.html --out arquivo.json [--overwrite]

Use --help para esta ajuda. Node.js 20 ou superior \xE9 obrigat\xF3rio.
A CLI n\xE3o executa SQL, n\xE3o usa a rede e n\xE3o chama modelos de linguagem.
`;
var CliError = class extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
  exitCode;
};
function printJSON(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}
`);
}
function toJSON(value) {
  return `${JSON.stringify(value, null, 2)}
`;
}
function projectJSON(project) {
  const content = toJSON(project);
  if (Buffer.byteLength(content, "utf8") > MAX_JSON_BYTES) throw new CliError("O JSON normalizado excede o limite de 2 MiB para exporta\xE7\xE3o.");
  return content;
}
function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
function isMissing(error) {
  return error?.code === "ENOENT";
}
function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}
function unchanged(a, b) {
  return sameFile(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs;
}
function signature(value) {
  return { dev: value.dev, ino: value.ino, size: value.size, mtimeMs: value.mtimeMs };
}
function parseOptions(args) {
  if (args.length === 1 && args[0] === "--help") return null;
  const command = args[0];
  const allowed = {
    doctor: [],
    validate: ["schema", "report"],
    build: ["schema", "out", "dialect", "overwrite"],
    sql: ["schema", "out", "dialect", "overwrite"],
    extract: ["html", "out", "overwrite"]
  };
  if (!Object.hasOwn(allowed, command)) throw new CliError("Informe um comando v\xE1lido. Use --help para consultar a sintaxe.");
  if (args.length === 2 && args[1] === "--help") return null;
  const values = {};
  for (let i = 1; i < args.length; i++) {
    const key = args[i].startsWith("--") ? args[i].slice(2) : "";
    if (!allowed[command].includes(key)) throw new CliError(`Op\xE7\xE3o n\xE3o reconhecida para ${command}: ${args[i]}.`);
    if (Object.hasOwn(values, key)) throw new CliError(`A op\xE7\xE3o --${key} est\xE1 repetida.`);
    if (key === "overwrite") {
      values[key] = true;
      continue;
    }
    const value = args[++i];
    if (!value || value.startsWith("--")) throw new CliError(`Informe um valor depois de --${key}.`);
    values[key] = value;
  }
  const required = command === "doctor" ? [] : command === "validate" ? ["schema"] : command === "extract" ? ["html", "out"] : ["schema", "out"];
  for (const key of required) if (!values[key]) throw new CliError(`A op\xE7\xE3o --${key} \xE9 obrigat\xF3ria para ${command}.`);
  if (values.dialect && !DIALECTS.includes(values.dialect)) throw new CliError("Dialeto inv\xE1lido. Use postgresql, mysql ou sqlite.");
  return { command, ...values, overwrite: values.overwrite === true };
}
function requireNode() {
  if (Number(process.versions.node.split(".")[0]) < 20) throw new CliError("Esta CLI exige Node.js 20 ou superior.");
}
async function readInput(path, limit, label) {
  const absolute = resolve(path);
  let handle;
  try {
    const canonical = await realpath(absolute);
    const initial = await stat(canonical);
    if (!initial.isFile()) throw new CliError(`${label} precisa ser um arquivo comum: ${absolute}.`);
    if (initial.size > limit) throw new CliError(`${label} excede o limite de ${limit / 1024 / 1024} MiB.`);
    handle = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = await handle.stat();
    if (!opened.isFile() || !sameFile(initial, opened)) throw new CliError(`${label} mudou durante a leitura. Tente novamente.`);
    const buffer = Buffer.alloc(Math.min(limit + 1, Math.max(opened.size + 1, 4096)));
    const chunks = [];
    let total = 0;
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, limit + 1 - total), null);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > limit) throw new CliError(`${label} excede o limite de ${limit / 1024 / 1024} MiB.`);
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
    if (!unchanged(opened, await handle.stat())) throw new CliError(`${label} mudou durante a leitura. Tente novamente.`);
    const content = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    return { path: canonical, content, signature: signature(opened) };
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(`N\xE3o foi poss\xEDvel ler ${label.toLowerCase()} em ${absolute}: ${errorMessage(error)}`);
  } finally {
    await handle?.close();
  }
}
function identityIssues(raw) {
  const issues = [];
  const seen = /* @__PURE__ */ new Set();
  const check = (value, label) => {
    if (!isRecord(value)) return;
    const id = value.id;
    const valid = typeof id === "string" && id.length > 0 && id.length <= 160 && id === id.trim() && !/[\u0000-\u001f\u007f]/.test(id);
    if (!valid || seen.has(id)) issues.push({ id: `import_id_${issues.length}`, severity: "error", message: `${label}: informe um ID expl\xEDcito, \xFAnico, com 1 a 160 caracteres, sem espa\xE7os nas extremidades ou caracteres de controle.` });
    if (valid) seen.add(id);
  };
  check(raw, "Projeto");
  if (!isRecord(raw)) return issues;
  if (Array.isArray(raw.tables)) raw.tables.forEach((table, i) => {
    check(table, `Tabela ${i + 1}`);
    if (!isRecord(table)) return;
    if (Array.isArray(table.columns)) table.columns.forEach((column, j) => check(column, `Campo ${j + 1} da tabela ${i + 1}`));
    if (Array.isArray(table.indexes)) table.indexes.forEach((index, j) => check(index, `\xCDndice ${j + 1} da tabela ${i + 1}`));
  });
  if (Array.isArray(raw.relations)) raw.relations.forEach((relation, i) => check(relation, `Rela\xE7\xE3o ${i + 1}`));
  return issues;
}
function createReport(project, issues, dialect) {
  const errors = issues.filter((issue) => issue.severity === "error").length;
  return {
    tool: "database-design",
    reportVersion: 1,
    valid: errors === 0,
    dialect,
    project: project ? { id: project.id, name: project.name, tables: project.tables.length, relations: project.relations.length } : null,
    errors,
    warnings: issues.length - errors,
    issues
  };
}
function assessJSON(content, dialectOverride) {
  let raw;
  let project = null;
  let dialect = dialectOverride ?? null;
  let issues = [];
  try {
    raw = JSON.parse(content);
    if (isRecord(raw)) {
      if (!dialect) dialect = raw.dialect === void 0 ? "postgresql" : DIALECTS.includes(raw.dialect) ? raw.dialect : null;
      raw = { ...raw, ...dialectOverride ? { dialect: dialectOverride } : {}, updatedAt: raw.updatedAt === void 0 ? UNKNOWN_DATE : raw.updatedAt };
    }
    issues = identityIssues(raw);
    if (issues.length === 0) {
      project = normalizeProject(raw);
      dialect = project.dialect;
      issues = validateProject(project);
    }
  } catch (error) {
    const message = error instanceof SyntaxError ? `JSON inv\xE1lido: ${error.message}` : errorMessage(error);
    issues.push({ id: "import_error", severity: "error", message });
  }
  return { project, report: createReport(project, issues, dialect) };
}
function requireValid(assessment) {
  if (!assessment.report.valid || !assessment.project) {
    printJSON(assessment.report);
    throw new CliError(`O schema cont\xE9m ${assessment.report.errors} erro(s). Nenhum artefato foi criado ou alterado.`, 2);
  }
  return assessment.project;
}
function decodeAttribute(value) {
  return value.replace(/&(?:#(\d+)|#x([\da-f]+)|(amp|quot|apos|lt|gt));/gi, (match, decimal, hex, named) => {
    if (named) return { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" }[named.toLowerCase()];
    const point = parseInt(decimal ?? hex, decimal ? 10 : 16);
    return point >= 0 && point <= 1114111 ? String.fromCodePoint(point) : match;
  });
}
function embeddedJSON(html) {
  const tokens = /<!--[\s\S]*?-->|<([a-z][\w:-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
  const candidates = [];
  let match;
  while (match = tokens.exec(html)) {
    if (!match[1]) continue;
    const tag = match[1].toLowerCase();
    const attributes = [...match[2].matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)];
    const values = (name) => attributes.filter((item) => item[1].toLowerCase() === name).map((item) => decodeAttribute(item[2] ?? item[3] ?? item[4] ?? ""));
    const ids = values("id");
    let content = null;
    if (["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes"].includes(tag)) {
      const ending = new RegExp(`</${tag}\\s*>`, "gi");
      ending.lastIndex = tokens.lastIndex;
      const end = ending.exec(html);
      if (end) {
        content = html.slice(tokens.lastIndex, end.index);
        tokens.lastIndex = ending.lastIndex;
      } else tokens.lastIndex = html.length;
    }
    if (ids.includes(MARKER_ID)) candidates.push({ tag, types: values("type"), ids, content });
  }
  if (candidates.length !== 1) throw new CliError("O HTML deve conter exatamente um marcador schema-embedded-project. Use um HTML exportado por esta skill.");
  const marker = candidates[0];
  if (marker.tag !== "script" || marker.ids.length !== 1 || marker.types.length !== 1 || marker.types[0] !== "application/json" || marker.content === null) throw new CliError("O marcador do HTML est\xE1 malformado; \xE9 necess\xE1rio um script inerte do tipo application/json.");
  if (Buffer.byteLength(marker.content, "utf8") > MAX_JSON_BYTES) throw new CliError("O snapshot JSON incorporado excede o limite de 2 MiB.");
  return marker.content;
}
function embedProject(template, project) {
  if (embeddedJSON(template).trim() !== "null" || template.indexOf(MARKER) < 0 || template.indexOf(MARKER) !== template.lastIndexOf(MARKER)) throw new CliError("O template HTML est\xE1 incompat\xEDvel: o marcador exato deve aparecer uma vez, com o valor null.");
  const encoded = JSON.stringify(project).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  if (Buffer.byteLength(encoded, "utf8") > MAX_JSON_BYTES) throw new CliError("O JSON normalizado excede o limite de 2 MiB para exporta\xE7\xE3o.");
  const html = template.replace(MARKER, () => `<script id="${MARKER_ID}" type="application/json">${encoded}</script>`);
  if (Buffer.byteLength(html, "utf8") > MAX_HTML_BYTES) throw new CliError("O HTML gerado excede o limite de 8 MiB.");
  return html;
}
async function existingPath(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}
function parentPaths(directory) {
  const parts = [];
  let current = resolve(directory);
  while (current !== parse(current).root) {
    parts.unshift(current);
    current = dirname(current);
  }
  parts.unshift(current);
  return parts;
}
async function checkParents(directory) {
  for (const path of parentPaths(directory)) {
    const info = await existingPath(path);
    if (info?.isSymbolicLink()) throw new CliError(`O caminho de sa\xEDda passa por um link simb\xF3lico: ${path}. Use o caminho real.`);
    if (info && !info.isDirectory()) throw new CliError(`O diret\xF3rio de sa\xEDda est\xE1 bloqueado por um arquivo: ${path}.`);
  }
}
async function planOutputs(files, inputs, overwrite) {
  const plans = [];
  for (const file of files) {
    const path = resolve(file.path);
    await checkParents(dirname(path));
    const info = await existingPath(path);
    if (info?.isSymbolicLink() || info && !info.isFile()) throw new CliError(`A sa\xEDda precisa ser um arquivo comum, sem link simb\xF3lico: ${path}.`);
    if (inputs.some((input) => input.path === path || info && sameFile(input.signature, info))) throw new CliError(`Entrada e sa\xEDda apontam para o mesmo arquivo: ${path}. Escolha outro destino.`);
    if (info && !overwrite) throw new CliError(`A sa\xEDda j\xE1 existe: ${path}. Escolha outro destino${files.length > 1 || basename(path) !== "validation.json" ? " ou use --overwrite quando o comando permitir" : ""}.`);
    if (plans.some((plan) => plan.path === path || info && plan.previous && sameFile(info, plan.previous))) throw new CliError("Dois arquivos de sa\xEDda apontam para o mesmo destino.");
    plans.push({ path, content: file.content, previous: info ? signature(info) : null });
  }
  return plans;
}
async function createParents(directory, created) {
  for (const path of parentPaths(directory)) {
    const info = await existingPath(path);
    if (info?.isSymbolicLink() || info && !info.isDirectory()) throw new CliError(`O destino mudou durante a prepara\xE7\xE3o: ${path}.`);
    if (!info) {
      await mkdir(path);
      created.push(path);
    }
  }
}
async function assertUnchanged(plan) {
  const current = await existingPath(plan.path);
  if (current?.isSymbolicLink() || (plan.previous ? !current || !unchanged(plan.previous, current) : !!current)) throw new CliError(`A sa\xEDda mudou durante a opera\xE7\xE3o: ${plan.path}. Tente novamente.`);
}
async function writeAtomic(plans) {
  const createdDirectories = [];
  const committed = [];
  let staging = null;
  let preserveStaging = false;
  try {
    const directory = dirname(plans[0].path);
    if (plans.some((plan) => dirname(plan.path) !== directory)) throw new CliError("As sa\xEDdas de uma opera\xE7\xE3o devem compartilhar o mesmo diret\xF3rio.");
    await createParents(directory, createdDirectories);
    staging = await mkdtemp(join(directory, ".database-design-"));
    for (let i = 0; i < plans.length; i++) {
      const handle = await open(join(staging, `new-${i}`), "wx", 420);
      try {
        await handle.writeFile(plans[i].content, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await assertUnchanged(plans[i]);
      if (plans[i].previous) await copyFile(plans[i].path, join(staging, `old-${i}`), constants.COPYFILE_EXCL);
    }
    for (const plan of plans) await assertUnchanged(plan);
    for (let i = 0; i < plans.length; i++) {
      const plan = plans[i];
      await checkParents(directory);
      await assertUnchanged(plan);
      const prepared = join(staging, `new-${i}`);
      const installed = signature(await stat(prepared));
      if (plan.previous) await rename(prepared, plan.path);
      else await link(prepared, plan.path);
      committed.push({ plan, installed, backup: plan.previous ? join(staging, `old-${i}`) : null });
    }
  } catch (error) {
    for (const item of committed.reverse()) {
      try {
        const current = await existingPath(item.plan.path);
        if (!current || !sameFile(current, item.installed)) throw new Error("A sa\xEDda foi alterada por outro processo.");
        if (item.backup) await rename(item.backup, item.plan.path);
        else await unlink(item.plan.path);
      } catch {
        preserveStaging = true;
      }
    }
    const recovery = preserveStaging ? ` H\xE1 c\xF3pias de recupera\xE7\xE3o em ${staging}; preserve essa pasta.` : "";
    throw new CliError(`N\xE3o foi poss\xEDvel concluir a grava\xE7\xE3o: ${errorMessage(error)}${recovery}`);
  } finally {
    if (staging && !preserveStaging) {
      try {
        await rm(staging, { recursive: true, force: true });
      } catch {
        process.stderr.write(`Aviso: n\xE3o foi poss\xEDvel remover os tempor\xE1rios em ${staging}.
`);
      }
    }
    if (!committed.length || committed.length < plans.length) {
      for (const directory of createdDirectories.reverse()) {
        try {
          await rmdir(directory);
        } catch {
        }
      }
    }
  }
}
async function saveFiles(files, inputs, overwrite) {
  const plans = await planOutputs(files, inputs, overwrite);
  await writeAtomic(plans);
  return plans.map((plan) => plan.path);
}
function showWarnings(report) {
  for (const issue of report.issues.filter((item) => item.severity === "warning")) process.stderr.write(`Aviso: ${issue.message}
`);
}
async function doctor() {
  const template = await readInput(TEMPLATE, MAX_HTML_BYTES, "Template HTML");
  if (embeddedJSON(template.content).trim() !== "null" || template.content.indexOf(MARKER) < 0 || template.content.indexOf(MARKER) !== template.content.lastIndexOf(MARKER)) throw new CliError("O template n\xE3o cont\xE9m exatamente um marcador vazio compat\xEDvel.");
  printJSON({ ok: true, command: "doctor", node: process.versions.node, nodeMinimum: "20", template: template.path, templateBytes: template.signature.size, checks: { node: true, template: true, embeddedMarker: true }, scope: "Verifica a CLI e seus assets. N\xE3o verifica a instala\xE7\xE3o ou autentica\xE7\xE3o do Claude Code." });
}
async function validate(options) {
  const input = await readInput(options.schema, MAX_JSON_BYTES, "Schema JSON");
  const { report } = assessJSON(input.content);
  if (options.report) await saveFiles([{ path: options.report, content: toJSON(report) }], [input], false);
  printJSON(report);
  showWarnings(report);
  if (!report.valid) throw new CliError(`O schema cont\xE9m ${report.errors} erro(s). Consulte o relat\xF3rio JSON.`, 2);
}
async function buildOrSQL(options) {
  const input = await readInput(options.schema, MAX_JSON_BYTES, "Schema JSON");
  const assessment = assessJSON(input.content, options.dialect);
  const project = requireValid(assessment);
  const sql = generateSQL(project);
  const inputs = [input];
  let files = [{ path: options.out, content: sql }];
  if (options.command === "build") {
    const template = await readInput(TEMPLATE, MAX_HTML_BYTES, "Template HTML");
    inputs.push(template);
    files = [
      { path: join(options.out, "schema.json"), content: projectJSON(project) },
      { path: join(options.out, "diagram.html"), content: embedProject(template.content, project) },
      { path: join(options.out, "schema.sql"), content: sql },
      { path: join(options.out, "database.md"), content: exportProjectMarkdown(project) },
      { path: join(options.out, "validation.json"), content: toJSON(assessment.report) }
    ];
  }
  const outputs = await saveFiles(files, inputs, options.overwrite);
  showWarnings(assessment.report);
  printJSON({ ok: true, command: options.command, dialect: project.dialect, project: assessment.report.project, files: outputs, validation: { errors: assessment.report.errors, warnings: assessment.report.warnings } });
}
async function extract(options) {
  const input = await readInput(options.html, MAX_HTML_BYTES, "HTML");
  const assessment = assessJSON(embeddedJSON(input.content));
  const project = requireValid(assessment);
  const outputs = await saveFiles([{ path: options.out, content: projectJSON(project) }], [input], options.overwrite);
  showWarnings(assessment.report);
  printJSON({ ok: true, command: "extract", dialect: project.dialect, project: assessment.report.project, files: outputs, snapshot: "Extrai o \xFAltimo snapshot incorporado ao HTML exportado. N\xE3o acessa altera\xE7\xF5es n\xE3o exportadas no navegador ou localStorage." });
}
async function main() {
  const options = parseOptions(process.argv.slice(2));
  if (!options) {
    process.stdout.write(HELP);
    return;
  }
  requireNode();
  if (options.command === "doctor") await doctor();
  else if (options.command === "validate") await validate(options);
  else if (options.command === "extract") await extract(options);
  else await buildOrSQL(options);
}
main().catch((error) => {
  process.stderr.write(`Erro: ${errorMessage(error)}
`);
  process.exitCode = error instanceof CliError ? error.exitCode : 1;
});
