'use client';

import { useEffect, useId, useRef, useState } from 'react';
import {
  ArrowDown, ArrowUp, Check, ChevronDown, ChevronRight, Columns3, Database,
  Hash, KeyRound, Link2, ListFilter, Plus, Settings2, Table2, Trash2, X,
} from 'lucide-react';
import type { Column, Project, ReferenceAction, Relation, Table, TableIndex } from '../schema-types';
import { COLUMN_TYPES, TABLE_COLORS, createColumn, createId } from '../schema-engine';
import './properties.css';

export type PropertiesPanelProps = {
  project: Project;
  tableId: string | null;
  relationId: string | null;
  onChange: (project: Project, label: string) => void;
  onSelectTable: (id: string) => void;
  onSelectRelation: (id: string) => void;
  onClose: () => void;
  onDeleteTable: (id: string) => void;
  onDeleteRelation: (id: string) => void;
  onCreateRelation: (tableId?: string, columnId?: string) => void;
};

type BlurInputProps = {
  value: string;
  onCommit: (value: string) => void;
  placeholder?: string;
  label?: string;
  ariaLabel?: string;
  multiline?: boolean;
  className?: string;
  maxLength?: number;
};

function BlurInput({ value, onCommit, placeholder, label, ariaLabel, multiline, className = '', maxLength = 500 }: BlurInputProps) {
  const [draft, setDraft] = useState(value);
  const focused = useRef(false);
  const id = useId();
  useEffect(() => { if (!focused.current) setDraft(value); }, [value]);
  const commit = () => {
    focused.current = false;
    const committed = draft.trim();
    setDraft(committed);
    if (committed !== value) onCommit(committed);
  };
  const common = {
    id, value: draft, placeholder, maxLength,
    'aria-label': ariaLabel || label,
    className: `prop-input ${className}`,
    onFocus: () => { focused.current = true; },
    onBlur: commit,
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setDraft(event.target.value),
    onKeyDown: (event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      if (event.key === 'Enter' && !multiline) event.currentTarget.blur();
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setDraft(value);
      }
    },
  };
  return <div className="prop-input-wrap">
    {label && <label className="prop-label" htmlFor={id}>{label}</label>}
    {multiline ? <textarea {...common} rows={3} /> : <input {...common} type="text" spellCheck={false} />}
  </div>;
}

function Toggle({ checked, onChange, label, hint, disabled = false }: {
  checked: boolean; onChange: (value: boolean) => void; label: string; hint?: string; disabled?: boolean;
}) {
  return <label className={`prop-toggle-row ${disabled ? 'is-disabled' : ''}`} title={hint}>
    <span className="prop-toggle-copy"><span>{label}</span>{hint && <small>{hint}</small>}</span>
    <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} disabled={disabled} />
    <span className="prop-switch" aria-hidden="true" />
  </label>;
}

function InlineConfirm({ text, onConfirm, onCancel }: { text: string; onConfirm: () => void; onCancel: () => void }) {
  return <div className="prop-confirm" role="alert">
    <p>{text}</p>
    <div><button className="prop-button" onClick={onCancel}>Cancelar</button><button className="prop-button prop-danger-solid" onClick={onConfirm}>Excluir</button></div>
  </div>;
}

function ColumnEditor({ column, index, count, table, project, open, onToggle, onUpdate, onMove, onDelete, onCreateRelation }: {
  column: Column; index: number; count: number; table: Table; project: Project; open: boolean;
  onToggle: () => void; onUpdate: (patch: Partial<Column>) => void;
  onMove: (direction: -1 | 1) => void; onDelete: () => void;
  onCreateRelation: () => void;
}) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const relationCount = project.relations.filter((relation) =>
    (relation.fromTableId === table.id && relation.fromColumnId === column.id) ||
    (relation.toTableId === table.id && relation.toColumnId === column.id)).length;
  const indexCount = table.indexes.filter((item) => item.columns.includes(column.id)).length;
  const foreign = project.relations.some((relation) => relation.fromTableId === table.id && relation.fromColumnId === column.id);
  const supportsLength = ['VARCHAR', 'CHAR', 'DECIMAL'].includes(column.type);
  const supportsIdentity = ['INTEGER', 'SMALLINT', 'BIGINT'].includes(column.type);
  const deleteDescription = relationCount || indexCount
    ? `Excluir ${column.name || 'este campo'} também remove ${relationCount} relação(ões) e ${indexCount} índice(s) associados.`
    : `Excluir o campo ${column.name || 'sem nome'}? Você poderá desfazer a alteração.`;
  return <section className={`prop-column ${open ? 'is-open' : ''}`}>
    <button className="prop-column-head" onClick={onToggle} aria-expanded={open}>
      <span className={`prop-field-icon ${column.primaryKey ? 'is-primary' : foreign ? 'is-foreign' : ''}`}>
        {column.primaryKey ? <KeyRound size={14} /> : foreign ? <Link2 size={14} /> : <Hash size={14} />}
      </span>
      <span className="prop-column-name">{column.name || 'campo_sem_nome'}</span>
      <span className="prop-type-label">{column.type.toLowerCase()}</span>
      <ChevronDown size={14} className="prop-expand-icon" />
    </button>
    {open && <div className="prop-column-body">
      <BlurInput label="Nome do campo" value={column.name} onCommit={(name) => onUpdate({ name })} maxLength={63} />
      <div className={`prop-grid ${supportsLength ? 'prop-type-grid' : ''}`}>
        <label className="prop-control"><span className="prop-label">Tipo de dado</span>
          <select value={column.type} onChange={(event) => {
            const type = event.target.value;
            onUpdate({ type, length: ['VARCHAR', 'CHAR'].includes(type) ? '255' : type === 'DECIMAL' ? '10,2' : '', defaultValue: '', autoIncrement: ['INTEGER', 'SMALLINT', 'BIGINT'].includes(type) ? column.autoIncrement : false });
          }}>
            {!COLUMN_TYPES.includes(column.type) && <option value={column.type}>{column.type}</option>}
            {COLUMN_TYPES.map((type) => <option key={type} value={type}>{type}</option>)}
          </select>
        </label>
        {supportsLength && <BlurInput label={column.type === 'DECIMAL' ? 'Precisão' : 'Tamanho'} value={column.length} onCommit={(length) => onUpdate({ length })} placeholder={column.type === 'DECIMAL' ? '10,2' : '255'} maxLength={12} />}
      </div>
      <div className="prop-toggles">
        <Toggle label="Chave primária" checked={column.primaryKey} onChange={(primaryKey) => onUpdate({ primaryKey, nullable: primaryKey ? false : column.nullable, autoIncrement: primaryKey ? column.autoIncrement : false })} />
        <Toggle label="Permitir nulo" checked={column.nullable} disabled={column.primaryKey} onChange={(nullable) => onUpdate({ nullable })} />
        <Toggle label="Valor único" checked={column.unique} onChange={(unique) => onUpdate({ unique })} />
        {supportsIdentity && <Toggle label="Auto incremento" checked={column.autoIncrement} onChange={(autoIncrement) => onUpdate({ autoIncrement, primaryKey: autoIncrement ? true : column.primaryKey, nullable: autoIncrement ? false : column.nullable, defaultValue: autoIncrement ? '' : column.defaultValue })} />}
      </div>
      {!column.autoIncrement && <BlurInput label="Valor padrão" value={column.defaultValue} onCommit={(defaultValue) => onUpdate({ defaultValue })} placeholder={['TIMESTAMP', 'TIMESTAMPTZ', 'DATE'].includes(column.type) ? 'Ex.: CURRENT_TIMESTAMP' : 'Nenhum'} maxLength={500} />}
      <BlurInput label="Descrição" value={column.comment} onCommit={(comment) => onUpdate({ comment })} placeholder="O que este campo representa?" multiline maxLength={1500} />
      <div className="prop-column-actions">
        <button className="prop-link-button" onClick={onCreateRelation}><Link2 size={14} /> Relacionar</button>
        <div className="prop-button-group">
          <button className="prop-icon-button" title="Mover campo para cima" aria-label={`Mover ${column.name} para cima`} onClick={() => onMove(-1)} disabled={index === 0}><ArrowUp size={14} /></button>
          <button className="prop-icon-button" title="Mover campo para baixo" aria-label={`Mover ${column.name} para baixo`} onClick={() => onMove(1)} disabled={index === count - 1}><ArrowDown size={14} /></button>
          <button className="prop-icon-button prop-danger" title="Excluir campo" aria-label={`Excluir campo ${column.name}`} onClick={() => setConfirmDelete(true)}><Trash2 size={14} /></button>
        </div>
      </div>
      {confirmDelete && <InlineConfirm text={deleteDescription} onCancel={() => setConfirmDelete(false)} onConfirm={onDelete} />}
    </div>}
  </section>;
}

function IndexEditor({ index, table, onUpdate, onDelete }: {
  index: TableIndex; table: Table; onUpdate: (patch: Partial<TableIndex>) => void; onDelete: () => void;
}) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  return <section className="prop-index-card">
    <div className="prop-index-heading"><ListFilter size={15} /><strong>{index.unique ? 'Índice único' : 'Índice'}</strong>
      <button className="prop-icon-button prop-danger" aria-label={`Excluir índice ${index.name}`} onClick={() => setConfirmDelete(true)}><Trash2 size={14} /></button>
    </div>
    <BlurInput label="Nome" value={index.name} onCommit={(name) => onUpdate({ name })} maxLength={63} />
    <div className="prop-index-column-section"><span className="prop-label">Campos do índice</span>
      <p className="prop-help">Selecione na ordem em que devem compor o índice.</p>
      <div className="prop-index-columns">{table.columns.map((column) => {
        const position = index.columns.indexOf(column.id);
        return <label key={column.id} className={`prop-check-row ${position >= 0 ? 'is-checked' : ''}`}>
          <input type="checkbox" checked={position >= 0} onChange={(event) => onUpdate({ columns: event.target.checked ? [...index.columns, column.id] : index.columns.filter((id) => id !== column.id) })} />
          <span>{column.name}</span>{position >= 0 && <small>{position + 1}</small>}
        </label>;
      })}</div>
    </div>
    <Toggle label="Combinação única" checked={index.unique} onChange={(unique) => onUpdate({ unique })} />
    {confirmDelete && <InlineConfirm text={`Excluir o índice ${index.name || 'sem nome'}?`} onCancel={() => setConfirmDelete(false)} onConfirm={onDelete} />}
  </section>;
}

function RelatedTables({ project, table, onSelectRelation, onCreateRelation }: {
  project: Project; table: Table; onSelectRelation: (id: string) => void; onCreateRelation: () => void;
}) {
  const relations = project.relations.filter((relation) => relation.fromTableId === table.id || relation.toTableId === table.id);
  return <section className="prop-related-section">
    <div className="prop-section-heading"><span>Relacionamentos</span><span className="prop-count">{relations.length}</span><button className="prop-icon-button" aria-label="Novo relacionamento" onClick={onCreateRelation}><Plus size={15} /></button></div>
    {relations.length === 0 ? <p className="prop-help">Esta tabela ainda não tem relacionamentos.</p> : <div className="prop-related-list">{relations.map((relation) => {
      const isOrigin = relation.fromTableId === table.id;
      const other = project.tables.find((item) => item.id === (isOrigin ? relation.toTableId : relation.fromTableId));
      const ownColumn = table.columns.find((column) => column.id === (isOrigin ? relation.fromColumnId : relation.toColumnId));
      return <button key={relation.id} className="prop-related-button" onClick={() => onSelectRelation(relation.id)}>
        <Link2 size={15} /><span><strong>{other?.name || 'Tabela removida'}</strong><small>{ownColumn?.name || 'Campo removido'} · {isOrigin ? 'referencia' : 'referenciada por'}</small></span><span className="prop-cardinality">{relation.kind === 'one-to-one' ? '1:1' : isOrigin ? 'N:1' : '1:N'}</span><ChevronRight size={14} />
      </button>;
    })}</div>}
  </section>;
}

function TableProperties({ table, ...props }: PropertiesPanelProps & { table: Table }) {
  const [tab, setTab] = useState<'fields' | 'indexes' | 'details'>('fields');
  const [openColumn, setOpenColumn] = useState<string | null>(null);
  const updateTable = (patch: Partial<Table>, label: string) => props.onChange({ ...props.project, tables: props.project.tables.map((item) => item.id === table.id ? { ...item, ...patch } : item) }, label);
  const updateColumn = (id: string, patch: Partial<Column>) => updateTable({ columns: table.columns.map((column) => column.id === id ? { ...column, ...patch } : column) }, 'Editar campo');
  const deleteColumn = (id: string) => props.onChange({
    ...props.project,
    tables: props.project.tables.map((item) => item.id === table.id ? { ...item, columns: item.columns.filter((column) => column.id !== id), indexes: item.indexes.filter((index) => !index.columns.includes(id)) } : item),
    relations: props.project.relations.filter((relation) => !((relation.fromTableId === table.id && relation.fromColumnId === id) || (relation.toTableId === table.id && relation.toColumnId === id))),
  }, 'Excluir campo');
  const addColumn = () => {
    let suffix = table.columns.length + 1;
    while (table.columns.some((column) => column.name === `field_${suffix}`)) suffix += 1;
    const column = createColumn(`field_${suffix}`, { type: 'VARCHAR', length: '255', primaryKey: false, nullable: true });
    updateTable({ columns: [...table.columns, column] }, 'Adicionar campo');
    setOpenColumn(column.id);
  };
  const moveColumn = (index: number, direction: -1 | 1) => {
    const destination = index + direction;
    if (destination < 0 || destination >= table.columns.length) return;
    const columns = [...table.columns];
    [columns[index], columns[destination]] = [columns[destination], columns[index]];
    updateTable({ columns }, 'Reordenar campos');
  };
  const addIndex = () => {
    const prefix = `idx_${table.name}`.slice(0, 55);
    let suffix = table.indexes.length + 1;
    while (table.indexes.some((index) => index.name === `${prefix}_${suffix}`)) suffix += 1;
    const column = table.columns.find((item) => !item.primaryKey) || table.columns[0];
    const index: TableIndex = { id: createId(), name: `${prefix}_${suffix}`, unique: false, columns: column ? [column.id] : [] };
    updateTable({ indexes: [...table.indexes, index] }, 'Criar índice');
  };
  return <>
    <div className="prop-table-identity">
      <span className="prop-table-symbol" style={{ color: table.color, background: `${table.color}16` }}><Table2 size={19} /></span>
      <div><span className="prop-eyebrow">TABELA</span><BlurInput ariaLabel="Nome da tabela selecionada" value={table.name} onCommit={(name) => updateTable({ name }, 'Renomear tabela')} className="prop-table-name-input" maxLength={63} /></div>
      <span className="prop-count">{table.columns.length}</span>
    </div>
    <div className="prop-tabs" role="tablist" aria-label="Propriedades da tabela">
      <button role="tab" aria-selected={tab === 'fields'} className={tab === 'fields' ? 'is-active' : ''} onClick={() => setTab('fields')}><Columns3 size={14} /> Campos</button>
      <button role="tab" aria-selected={tab === 'indexes'} className={tab === 'indexes' ? 'is-active' : ''} onClick={() => setTab('indexes')}>Índices <span>{table.indexes.length}</span></button>
      <button role="tab" aria-selected={tab === 'details'} className={tab === 'details' ? 'is-active' : ''} onClick={() => setTab('details')}>Detalhes</button>
    </div>
    <div className="prop-scroll" role="tabpanel">
      {tab === 'fields' && <>
        <div className="prop-section-heading"><span>Campos da tabela</span><button className="prop-link-button" onClick={addColumn}><Plus size={14} /> Adicionar</button></div>
        <div className="prop-column-list">{table.columns.map((column, index) => <ColumnEditor
          key={column.id} column={column} index={index} count={table.columns.length} table={table} project={props.project}
          open={openColumn === column.id} onToggle={() => setOpenColumn(openColumn === column.id ? null : column.id)}
          onUpdate={(patch) => updateColumn(column.id, patch)} onDelete={() => deleteColumn(column.id)}
          onMove={(direction) => moveColumn(index, direction)} onCreateRelation={() => props.onCreateRelation(table.id, column.id)}
        />)}</div>
        {table.columns.length === 0 && <div className="prop-empty-inline"><Columns3 size={26} /><p>Comece adicionando o primeiro campo.</p><button className="prop-button prop-accent-button" onClick={addColumn}><Plus size={15} /> Adicionar campo</button></div>}
        {table.columns.length > 0 && <button className="prop-add-field" onClick={addColumn}><Plus size={15} /> Adicionar campo</button>}
        <div className="prop-legend"><span><KeyRound size={12} /> Chave primária</span><span><Link2 size={12} /> Chave estrangeira</span></div>
        <RelatedTables project={props.project} table={table} onSelectRelation={props.onSelectRelation} onCreateRelation={() => props.onCreateRelation(table.id)} />
      </>}
      {tab === 'indexes' && <>
        <div className="prop-section-heading"><span>Índices</span><button className="prop-link-button" onClick={addIndex}><Plus size={14} /> Adicionar</button></div>
        <p className="prop-help prop-intro-help">Defina consultas eficientes e combinações únicas de campos.</p>
        <div className="prop-index-list">{table.indexes.map((index) => <IndexEditor key={index.id} index={index} table={table}
          onUpdate={(patch) => updateTable({ indexes: table.indexes.map((item) => item.id === index.id ? { ...item, ...patch } : item) }, 'Editar índice')}
          onDelete={() => updateTable({ indexes: table.indexes.filter((item) => item.id !== index.id) }, 'Excluir índice')}
        />)}</div>
        {table.indexes.length === 0 && <div className="prop-empty-inline"><ListFilter size={28} /><p>Nenhum índice adicional.<br />Chaves primárias e campos únicos já são tratados pelo SQL.</p><button className="prop-button" onClick={addIndex}><Plus size={15} /> Criar índice</button></div>}
      </>}
      {tab === 'details' && <div className="prop-details">
        <BlurInput label="Nome da tabela" value={table.name} onCommit={(name) => updateTable({ name }, 'Renomear tabela')} maxLength={63} />
        <BlurInput label="Descrição da tabela" value={table.comment} onCommit={(comment) => updateTable({ comment }, 'Editar descrição da tabela')} placeholder="Descreva o propósito desta tabela…" multiline maxLength={2000} />
        <div><span className="prop-label">Cor no diagrama</span><div className="prop-color-options">{TABLE_COLORS.map((color) => <button key={color} className={table.color === color ? 'is-active' : ''} style={{ background: color }} onClick={() => updateTable({ color }, 'Alterar cor da tabela')} aria-label={`Cor ${color}`} aria-pressed={table.color === color}>{table.color === color && <Check size={14} />}</button>)}</div></div>
        <div className="prop-detail-stats"><div><span>Campos</span><strong>{table.columns.length}</strong></div><div><span>Chaves primárias</span><strong>{table.columns.filter((column) => column.primaryKey).length}</strong></div><div><span>Índices</span><strong>{table.indexes.length}</strong></div></div>
        <div className="prop-danger-zone"><span className="prop-label">Excluir tabela</span><p className="prop-help">Remove a tabela, seus campos e todos os relacionamentos associados.</p><button className="prop-button prop-danger-button" onClick={() => props.onDeleteTable(table.id)}><Trash2 size={14} /> Excluir {table.name}</button></div>
      </div>}
    </div>
    <div className="prop-footer"><Check size={13} /><span>Saia do campo para aplicar a edição</span></div>
  </>;
}

function isReferenceable(table: Table | undefined, column: Column): boolean {
  return Boolean(column.unique || (column.primaryKey && table?.columns.filter((item) => item.primaryKey).length === 1) || table?.indexes.some((index) => index.unique && index.columns.length === 1 && index.columns[0] === column.id));
}

const REFERENCE_ACTIONS: ReferenceAction[] = ['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL'];
const ACTION_LABELS: Record<ReferenceAction, string> = { 'NO ACTION': 'NO ACTION · validar ao executar', RESTRICT: 'RESTRICT · impedir alteração', CASCADE: 'CASCADE · propagar alteração', 'SET NULL': 'SET NULL · definir como nulo' };

function RelationProperties({ relation, ...props }: PropertiesPanelProps & { relation: Relation }) {
  const sourceTable = props.project.tables.find((table) => table.id === relation.fromTableId);
  const targetTable = props.project.tables.find((table) => table.id === relation.toTableId);
  const sourceColumn = sourceTable?.columns.find((column) => column.id === relation.fromColumnId);
  const targetColumn = targetTable?.columns.find((column) => column.id === relation.toColumnId);
  const updateRelation = (patch: Partial<Relation>) => {
    const nextRelation = { ...relation, ...patch };
    const tables = nextRelation.kind === 'one-to-one' ? props.project.tables.map((table) => table.id === nextRelation.fromTableId ? { ...table, columns: table.columns.map((column) => column.id === nextRelation.fromColumnId ? { ...column, unique: true } : column) } : table) : props.project.tables;
    props.onChange({ ...props.project, tables, relations: props.project.relations.map((item) => item.id === relation.id ? nextRelation : item) }, 'Editar relacionamento');
  };
  const setEndpointTable = (id: string, target: boolean) => {
    const table = props.project.tables.find((item) => item.id === id);
    const column = target ? table?.columns.find((item) => isReferenceable(table, item)) : table?.columns.find((item) => !item.primaryKey) || table?.columns[0];
    updateRelation(target ? { toTableId: id, toColumnId: column?.id || '' } : { fromTableId: id, fromColumnId: column?.id || '' });
  };
  const canSetNull = sourceColumn?.nullable;
  const invalidTarget = !targetColumn || !isReferenceable(targetTable, targetColumn);
  return <>
    <div className="prop-relation-identity"><span className="prop-table-symbol"><Link2 size={20} /></span><div><span className="prop-eyebrow">RELACIONAMENTO</span><strong>{relation.kind === 'one-to-one' ? 'Um para um' : 'Um para muitos'}</strong></div><span className="prop-relation-badge">{relation.kind === 'one-to-one' ? '1:1' : '1:N'}</span></div>
    <div className="prop-scroll prop-relation-form">
      <BlurInput label="Nome da constraint" value={relation.name} onCommit={(name) => updateRelation({ name })} maxLength={63} />
      <div className="prop-endpoint-card">
        <div className="prop-section-heading"><span>Origem · chave estrangeira</span><span className="prop-endpoint-indicator">{relation.kind === 'one-to-one' ? '1' : 'N'}</span></div>
        <label className="prop-control"><span className="prop-label">Tabela</span><select value={relation.fromTableId} onChange={(event) => setEndpointTable(event.target.value, false)}>{!sourceTable && <option value={relation.fromTableId}>Selecione uma tabela</option>}{props.project.tables.map((table) => <option key={table.id} value={table.id}>{table.name}</option>)}</select></label>
        <label className="prop-control"><span className="prop-label">Campo</span><select value={relation.fromColumnId} onChange={(event) => updateRelation({ fromColumnId: event.target.value })}>{!sourceColumn && <option value={relation.fromColumnId}>Selecione um campo</option>}{sourceTable?.columns.map((column) => <option key={column.id} value={column.id}>{column.name} · {column.type}</option>)}</select></label>
        {sourceTable && <button className="prop-link-button" onClick={() => props.onSelectTable(sourceTable.id)}><Table2 size={13} /> Editar {sourceTable.name}</button>}
      </div>
      <div className="prop-reference-label"><Link2 size={14} /><span>referencia</span></div>
      <div className="prop-endpoint-card">
        <div className="prop-section-heading"><span>Destino · chave referenciada</span><span className="prop-endpoint-indicator">1</span></div>
        <label className="prop-control"><span className="prop-label">Tabela</span><select value={relation.toTableId} onChange={(event) => setEndpointTable(event.target.value, true)}>{!targetTable && <option value={relation.toTableId}>Selecione uma tabela</option>}{props.project.tables.map((table) => <option key={table.id} value={table.id}>{table.name}</option>)}</select></label>
        <label className="prop-control"><span className="prop-label">Campo único</span><select value={relation.toColumnId} onChange={(event) => updateRelation({ toColumnId: event.target.value })}>{invalidTarget && <option value={relation.toColumnId}>{targetColumn ? `${targetColumn.name} · não é único` : 'Nenhuma chave selecionada'}</option>}{targetTable?.columns.filter((column) => isReferenceable(targetTable, column)).map((column) => <option key={column.id} value={column.id}>{column.name} · {column.type}</option>)}</select></label>
        {invalidTarget && <p className="prop-warning">O destino precisa ser uma chave primária simples ou um campo com restrição única.</p>}
        {targetTable && <button className="prop-link-button" onClick={() => props.onSelectTable(targetTable.id)}><Table2 size={13} /> Editar {targetTable.name}</button>}
      </div>
      <div className="prop-relation-options">
        <label className="prop-control"><span className="prop-label">Cardinalidade</span><select value={relation.kind} onChange={(event) => updateRelation({ kind: event.target.value as Relation['kind'] })}><option value="one-to-many">Um para muitos · 1:N</option><option value="one-to-one">Um para um · 1:1</option></select></label>
        {relation.kind === 'one-to-one' && <p className="prop-help">O campo de origem recebe uma restrição única para garantir a relação 1:1.</p>}
        {relation.kind === 'one-to-many' && sourceColumn && isReferenceable(sourceTable, sourceColumn) && <p className="prop-warning">A origem ainda é única. Para permitir vários registros por referência, remova a restrição única nas propriedades do campo.</p>}
        <label className="prop-control"><span className="prop-label">Ao excluir · ON DELETE</span><select value={relation.onDelete} onChange={(event) => updateRelation({ onDelete: event.target.value as ReferenceAction })}>{REFERENCE_ACTIONS.map((action) => <option key={action} value={action}>{ACTION_LABELS[action]}</option>)}</select></label>
        <label className="prop-control"><span className="prop-label">Ao atualizar · ON UPDATE</span><select value={relation.onUpdate} onChange={(event) => updateRelation({ onUpdate: event.target.value as ReferenceAction })}>{REFERENCE_ACTIONS.map((action) => <option key={action} value={action}>{ACTION_LABELS[action]}</option>)}</select></label>
        {!canSetNull && (relation.onDelete === 'SET NULL' || relation.onUpdate === 'SET NULL') && <p className="prop-warning">SET NULL exige que o campo de origem permita valores nulos. Ative essa opção nas propriedades do campo.</p>}
      </div>
      <div className="prop-danger-zone"><button className="prop-button prop-danger-button" onClick={() => props.onDeleteRelation(relation.id)}><Trash2 size={14} /> Excluir relacionamento</button></div>
    </div>
    <div className="prop-footer"><Link2 size={13} /><span>Relação baseada em chave estrangeira</span></div>
  </>;
}

export default function PropertiesPanel(props: PropertiesPanelProps) {
  const relation = props.relationId ? props.project.relations.find((item) => item.id === props.relationId) : undefined;
  const table = props.tableId ? props.project.tables.find((item) => item.id === props.tableId) : undefined;
  return <aside className="prop-panel" aria-label="Propriedades do elemento selecionado">
    <header className="prop-panel-header"><Settings2 size={16} /><h2>Propriedades</h2><button className="prop-icon-button" aria-label="Fechar propriedades" title="Fechar propriedades" onClick={props.onClose}><X size={17} /></button></header>
    {relation ? <RelationProperties key={relation.id} {...props} relation={relation} /> : table ? <TableProperties key={table.id} {...props} table={table} /> : <div className="prop-no-selection"><span><Database size={29} /></span><h3>Seu modelo, em detalhe.</h3><p>Selecione uma tabela ou um relacionamento para editar suas propriedades.</p><div><span><Table2 size={14} /> Tabelas e campos</span><span><Link2 size={14} /> Chaves e relações</span></div></div>}
  </aside>;
}
