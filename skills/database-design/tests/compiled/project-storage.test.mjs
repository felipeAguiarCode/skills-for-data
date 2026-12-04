// tests/project-storage.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";

// source/schema-engine.ts
var COLUMN_TYPES = ["UUID", "VARCHAR", "CHAR", "TEXT", "INTEGER", "SMALLINT", "BIGINT", "DECIMAL", "REAL", "DOUBLE", "BOOLEAN", "DATE", "TIME", "TIMESTAMP", "TIMESTAMPTZ", "JSON", "BLOB"];
var TABLE_COLORS = ["#ed9365", "#a99bea", "#68b8d0", "#84b991", "#ddb868", "#d58db9", "#8ba6dc", "#a1aaa5"];
var TYPE_ALIASES = { INT: "INTEGER", INT4: "INTEGER", INT8: "BIGINT", NUMERIC: "DECIMAL", DATETIME: "TIMESTAMP", JSONB: "JSON", FLOAT: "REAL", "DOUBLE PRECISION": "DOUBLE", BYTEA: "BLOB", BOOL: "BOOLEAN" };
var REFERENCE_ACTIONS = ["NO ACTION", "RESTRICT", "CASCADE", "SET NULL"];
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

// source/project-storage.ts
var STORAGE_KEY = "database-design.projects.v1";
var ACTIVE_KEY = "database-design.active.v1";
var MAX_PROJECTS = 30;
function getBrowserStorage() {
  try {
    if (typeof window === "undefined") return void 0;
    return window.localStorage;
  } catch {
    return void 0;
  }
}
function getValidProject(input) {
  try {
    if (!input || typeof input !== "object" || Array.isArray(input)) return null;
    const record = input;
    if (typeof record.id !== "string" || !record.id.trim()) return null;
    if (typeof record.updatedAt !== "string" || !Number.isFinite(Date.parse(record.updatedAt))) return null;
    return normalizeProject(input);
  } catch {
    return null;
  }
}
function getNewerProject(first, second) {
  return Date.parse(second.updatedAt) > Date.parse(first.updatedAt) ? second : first;
}
function readProjects(storage) {
  const serialized = storage.getItem(STORAGE_KEY);
  if (!serialized) return [];
  let input;
  try {
    input = JSON.parse(serialized);
  } catch {
    return [];
  }
  if (!Array.isArray(input)) return [];
  const projects = /* @__PURE__ */ new Map();
  for (const candidate of input) {
    const project = getValidProject(candidate);
    if (!project) continue;
    const previous = projects.get(project.id);
    projects.set(project.id, previous ? getNewerProject(previous, project) : project);
  }
  return [...projects.values()];
}
function getStoredProjects(storage) {
  try {
    const source = storage ?? getBrowserStorage();
    return source ? readProjects(source) : [];
  } catch {
    return [];
  }
}
function loadInitialProject(storage, embedded) {
  const embeddedProject = getValidProject(embedded);
  const source = storage ?? getBrowserStorage();
  const savedProjects = getStoredProjects(source);
  if (embeddedProject) {
    const savedCopy = savedProjects.find((project) => project.id === embeddedProject.id);
    return savedCopy ? getNewerProject(embeddedProject, savedCopy) : embeddedProject;
  }
  let activeId = null;
  try {
    activeId = source?.getItem(ACTIVE_KEY) ?? null;
  } catch {
  }
  return savedProjects.find((project) => project.id === activeId) ?? savedProjects[0] ?? null;
}
function persistProject(project, storage) {
  const destination = storage ?? getBrowserStorage();
  if (!destination) throw new Error("O armazenamento local est\xE1 indispon\xEDvel. Exporte o projeto em JSON para preservar suas altera\xE7\xF5es.");
  if (!project || typeof project.id !== "string" || !project.id.trim()) throw new Error("N\xE3o \xE9 poss\xEDvel salvar um projeto sem identidade.");
  const previousProjects = readProjects(destination);
  const nextProjects = [project, ...previousProjects.filter((item) => item.id !== project.id)].slice(0, MAX_PROJECTS);
  destination.setItem(STORAGE_KEY, JSON.stringify(nextProjects));
  destination.setItem(ACTIVE_KEY, project.id);
}

// tests/project-storage.test.ts
var MemoryStorage = class {
  values = /* @__PURE__ */ new Map();
  getItem(key) {
    return this.values.get(key) ?? null;
  }
  setItem(key, value) {
    this.values.set(key, value);
  }
};
function getProject(id, date = "2026-12-01T12:00:00.000Z", name = id) {
  return { ...createDemoProject("blank"), id, name, updatedAt: date };
}
function setProjects(storage, projects, activeId) {
  storage.setItem(STORAGE_KEY, JSON.stringify(projects));
  if (activeId) storage.setItem(ACTIVE_KEY, activeId);
}
test("an older HTML snapshot restores the newer saved copy with the same ID", () => {
  const storage = new MemoryStorage();
  const embedded = getProject("music-export", "2026-12-01T10:00:00.000Z", "Vers\xE3o exportada");
  const edited = getProject(embedded.id, "2026-12-01T11:00:00.000Z", "Minha edi\xE7\xE3o posterior");
  setProjects(storage, [edited], edited.id);
  assert.deepEqual(loadInitialProject(storage, embedded), edited);
  persistProject(loadInitialProject(storage, embedded), storage);
  assert.equal(getStoredProjects(storage)[0].name, "Minha edi\xE7\xE3o posterior");
});
test("a newer embedded schema wins over an older saved copy", () => {
  const storage = new MemoryStorage();
  const saved = getProject("same-project", "2026-11-30T08:00:00.000Z", "C\xF3pia antiga");
  const embedded = getProject(saved.id, "2026-12-01T08:00:00.000Z", "Snapshot atualizado");
  setProjects(storage, [saved], saved.id);
  assert.deepEqual(loadInitialProject(storage, embedded), embedded);
});
test("an embedded schema takes precedence over a different active project", () => {
  const storage = new MemoryStorage();
  const active = getProject("other-active-project", "2026-12-01T15:00:00.000Z");
  const embedded = getProject("exported-project", "2026-12-01T10:00:00.000Z");
  setProjects(storage, [active], active.id);
  assert.deepEqual(loadInitialProject(storage, embedded), embedded);
});
test("equal timestamps preserve the embedded schema rather than silently replacing it", () => {
  const storage = new MemoryStorage();
  const embedded = getProject("same-project", void 0, "Embedded");
  setProjects(storage, [getProject(embedded.id, embedded.updatedAt, "Saved")]);
  assert.equal(loadInitialProject(storage, embedded)?.name, "Embedded");
});
test("without a valid embedded schema the active saved project is restored", () => {
  const storage = new MemoryStorage();
  const first = getProject("first");
  const active = getProject("active");
  setProjects(storage, [first, active], active.id);
  assert.deepEqual(loadInitialProject(storage, null), active);
  assert.deepEqual(loadInitialProject(storage, { broken: true }), active);
});
test("missing or damaged active pointers fall back to the first valid saved project", () => {
  const storage = new MemoryStorage();
  const first = getProject("first");
  setProjects(storage, [first, getProject("second")], "deleted-project");
  assert.deepEqual(loadInitialProject(storage, null), first);
  const reader = { getItem: (key) => {
    if (key === ACTIVE_KEY) throw new Error("Blocked pointer");
    return storage.getItem(key);
  } };
  assert.deepEqual(loadInitialProject(reader, null), first);
});
test("blocked storage preserves the valid embedded project and never crashes restoration", () => {
  const embedded = getProject("offline-project");
  const blocked = { getItem: () => {
    throw new Error("SecurityError");
  } };
  assert.deepEqual(loadInitialProject(blocked, embedded), embedded);
  assert.deepEqual(getStoredProjects(blocked), []);
  assert.equal(loadInitialProject(blocked, null), null);
});
test("a blocked browser localStorage getter still allows embedded HTML to open", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  const embedded = getProject("private-browsing-export");
  Object.defineProperty(globalThis, "window", { configurable: true, value: Object.defineProperty({}, "localStorage", { get() {
    throw new Error("SecurityError");
  } }) });
  try {
    assert.deepEqual(getStoredProjects(), []);
    assert.deepEqual(loadInitialProject(void 0, embedded), embedded);
    assert.throws(() => persistProject(embedded), /armazenamento local está indisponível/);
  } finally {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  }
});
test("malformed saved records are omitted without dropping other valid projects", () => {
  const storage = new MemoryStorage();
  const valid = getProject("valid");
  setProjects(storage, [null, [], {}, { ...valid, id: "" }, { ...valid, updatedAt: "yesterday" }, { ...valid, tables: "invalid" }, { ...valid, dialect: "unsupported" }, valid]);
  assert.deepEqual(getStoredProjects(storage), [valid]);
  storage.setItem(STORAGE_KEY, "{invalid JSON");
  assert.deepEqual(getStoredProjects(storage), []);
  assert.deepEqual(loadInitialProject(storage, valid), valid);
});
test("duplicate saved identities retain the newest valid version", () => {
  const storage = new MemoryStorage();
  const older = getProject("duplicate", "2026-12-01T10:00:00.000Z", "Older");
  const newer = getProject("duplicate", "2026-12-01T12:00:00.000Z", "Newer");
  setProjects(storage, [older, getProject("other"), newer]);
  const stored = getStoredProjects(storage);
  assert.equal(stored.length, 2);
  assert.equal(stored[0].name, "Newer");
});
test("projects created from the same template remain separate when IDs are unique", () => {
  const storage = new MemoryStorage();
  const first = getProject("unique-template-copy-1", void 0, "Projeto de m\xFAsica");
  const second = getProject("unique-template-copy-2", void 0, "Projeto de m\xFAsica");
  persistProject(first, storage);
  persistProject(second, storage);
  assert.deepEqual(getStoredProjects(storage).map((project) => project.id), [second.id, first.id]);
  assert.equal(storage.getItem(ACTIVE_KEY), second.id);
  assert.deepEqual(loadInitialProject(storage, null), second);
});
test("saving edits replaces only the current identity and retains other saved projects", () => {
  const storage = new MemoryStorage();
  const current = getProject("current");
  const other = getProject("other");
  setProjects(storage, [current, other], current.id);
  const edited = { ...current, name: "Nome atualizado", updatedAt: "2026-12-01T16:00:00.000Z" };
  persistProject(edited, storage);
  assert.deepEqual(getStoredProjects(storage), [edited, other]);
  assert.equal(storage.getItem(ACTIVE_KEY), current.id);
});
test("an unfinished draft with empty SQL names is restored for correction without data loss", () => {
  const storage = new MemoryStorage();
  const table = createTable("notes");
  table.name = "";
  table.columns[1].name = "";
  const draft = { ...getProject("unfinished-draft"), tables: [table] };
  persistProject(draft, storage);
  const restored = loadInitialProject(storage, null);
  assert.ok(restored);
  assert.equal(restored.id, draft.id);
  assert.equal(restored.tables[0].name, "");
  assert.equal(restored.tables[0].columns[1].name, "");
  assert.ok(validateProject(restored).some((issue) => issue.severity === "error"));
});
test("saving unique projects retains the thirty most recently saved models", () => {
  const storage = new MemoryStorage();
  for (let index = 0; index < 35; index++) persistProject(getProject(`project-${index}`), storage);
  const stored = getStoredProjects(storage);
  assert.equal(stored.length, 30);
  assert.equal(stored[0].id, "project-34");
  assert.equal(stored[29].id, "project-5");
  assert.equal(storage.getItem(ACTIVE_KEY), "project-34");
});
test("a blocked collection read prevents a write that could erase other projects", () => {
  const writes = [];
  const storage = { getItem() {
    throw new Error("Read blocked");
  }, setItem(key, value) {
    writes.push([key, value]);
  } };
  assert.throws(() => persistProject(getProject("new"), storage), /Read blocked/);
  assert.deepEqual(writes, []);
});
test("a quota failure preserves the original collection and active pointer", () => {
  const memory = new MemoryStorage();
  const current = getProject("existing");
  setProjects(memory, [current], current.id);
  const storage = { getItem: (key) => memory.getItem(key), setItem() {
    throw new Error("QuotaExceededError");
  } };
  assert.throws(() => persistProject(getProject("new"), storage), /QuotaExceededError/);
  assert.deepEqual(getStoredProjects(memory), [current]);
  assert.equal(memory.getItem(ACTIVE_KEY), current.id);
});
