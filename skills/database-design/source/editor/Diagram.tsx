'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Plus, Minus, Maximize, MousePointer2, Hand, GitBranch, Undo2, Redo2, LayoutGrid, Table2, KeyRound, Hash, MoreHorizontal, Map as MapIcon, Crosshair } from 'lucide-react';
import type { Project, Table } from '../schema-types';

export const CARD_WIDTH = 264;
const HEADER_HEIGHT = 48;
const ROW_HEIGHT = 31;
export const getTableHeight = (table: Table) => HEADER_HEIGHT + table.columns.length * ROW_HEIGHT + 35;

type Point = {x:number; y:number};
type View = Point & {scale:number};
type Props = {
  project: Project;
  selectedIds: string[];
  selectedRelationId: string|null;
  onSelectTable:(id:string,additive?:boolean)=>void;
  onSelectRelation:(id:string)=>void;
  onClearSelection:()=>void;
  onMove:(positions:Record<string,Point>)=>void;
  onAddTable:()=>void;
  onAddColumn:(id:string)=>void;
  onConnect:(from:{tableId:string;columnId:string},to:{tableId:string;columnId:string})=>void;
  onTableMenu:(id:string,x:number,y:number)=>void;
  onLayout:()=>void;
  onUndo:()=>void;
  onRedo:()=>void;
  canUndo:boolean;
  canRedo:boolean;
  focusId?:string|null;
  fitKey:number;
};

const clamp = (value:number,min:number,max:number) => Math.max(min,Math.min(max,value));

export default function Diagram(props:Props) {
  const {project,selectedIds,selectedRelationId}=props;
  const canvasRef=useRef<HTMLDivElement>(null);
  const [view,setView]=useState<View>({x:44,y:48,scale:.9});
  const viewRef=useRef(view); viewRef.current=view;
  const [tool,setTool]=useState<'select'|'pan'|'relation'>('select');
  const [offsets,setOffsets]=useState<Record<string,Point>>({});
  const [linkSource,setLinkSource]=useState<{tableId:string;columnId:string}|null>(null);
  const [showMap,setShowMap]=useState(true);
  const [isMoving,setIsMoving]=useState(false);
  const [bounds,setBounds]=useState({width:1000,height:700});
  const spaceRef=useRef(false);
  const dragRef=useRef<null|{kind:'pan'|'table';start:Point;view:View;positions:Record<string,Point>;moved:boolean}>(null);
  const tables=project.tables.map(t=>offsets[t.id]?{...t,...offsets[t.id]}:t);
  const tableById=new Map(tables.map(t=>[t.id,t]));
  const contentBounds=()=>{
    if(!project.tables.length)return {minX:0,minY:0,maxX:900,maxY:600};
    return {minX:Math.min(...project.tables.map(t=>t.x)),minY:Math.min(...project.tables.map(t=>t.y)),maxX:Math.max(...project.tables.map(t=>t.x+CARD_WIDTH)),maxY:Math.max(...project.tables.map(t=>t.y+getTableHeight(t)))};
  };
  const fit=useCallback(()=>{
    const canvas=canvasRef.current; if(!canvas)return;
    const {width,height}=canvas.getBoundingClientRect();
    if(!project.tables.length){setView({x:48,y:48,scale:1});return;}
    const minX=Math.min(...project.tables.map(t=>t.x)); const minY=Math.min(...project.tables.map(t=>t.y));
    const maxX=Math.max(...project.tables.map(t=>t.x+CARD_WIDTH)); const maxY=Math.max(...project.tables.map(t=>t.y+getTableHeight(t)));
    const scale=clamp(Math.min((width-112)/(maxX-minX),(height-160)/(maxY-minY)),.2,1.08);
    setView({x:(width-(maxX-minX)*scale)/2-minX*scale,y:Math.max(46,(height-90-(maxY-minY)*scale)/2)-minY*scale,scale});
  },[project.tables]);
  const fitRef=useRef(fit); fitRef.current=fit;
  useEffect(()=>{const timer=setTimeout(()=>fitRef.current(),80);return()=>clearTimeout(timer);},[props.fitKey]);
  useEffect(()=>{
    const element=canvasRef.current;if(!element)return;
    const resize=new ResizeObserver(entries=>{const b=entries[0].contentRect;setBounds({width:b.width,height:b.height});});resize.observe(element);return()=>resize.disconnect();
  },[]);
  useEffect(()=>{
    if(!props.focusId)return;const table=project.tables.find(t=>t.id===props.focusId);const el=canvasRef.current;if(!table||!el)return;
    setView(v=>({...v,x:el.clientWidth/2-(table.x+CARD_WIDTH/2)*v.scale,y:el.clientHeight/2-(table.y+getTableHeight(table)/2)*v.scale}));
  },[props.focusId]); // focus only when explorer changes focus token
  const zoomAt=(factor:number,client?:Point)=>{
    const el=canvasRef.current;if(!el)return;const rect=el.getBoundingClientRect();
    const anchor=client?{x:client.x-rect.left,y:client.y-rect.top}:{x:rect.width/2,y:rect.height/2};
    setView(old=>{const scale=clamp(old.scale*factor,.18,2);return{x:anchor.x-(anchor.x-old.x)*scale/old.scale,y:anchor.y-(anchor.y-old.y)*scale/old.scale,scale};});
  };
  useEffect(()=>{
    const el=canvasRef.current;if(!el)return;
    const wheel=(event:WheelEvent)=>{event.preventDefault();if(event.ctrlKey||event.metaKey){zoomAt(Math.exp(-event.deltaY*.007),{x:event.clientX,y:event.clientY});}else if(event.shiftKey){setView(v=>({...v,x:v.x-event.deltaY,y:v.y-event.deltaX}));}else{setView(v=>({...v,x:v.x-event.deltaX,y:v.y-event.deltaY}));}};
    el.addEventListener('wheel',wheel,{passive:false});return()=>el.removeEventListener('wheel',wheel);
  },[]);
  useEffect(()=>{
    const down=(e:KeyboardEvent)=>{if((e.target as HTMLElement)?.closest('input,textarea,select,button,a,[contenteditable],[role="dialog"]'))return;if(e.code==='Space'){e.preventDefault();spaceRef.current=true;setIsMoving(true);}if(e.key==='Escape'){setLinkSource(null);setTool('select');}if(e.key==='1')fitRef.current();if(e.key==='v'||e.key==='V')setTool('select');if(e.key==='h'||e.key==='H')setTool('pan');if(e.key==='r'||e.key==='R')setTool('relation');};
    const up=(e:KeyboardEvent)=>{if(e.code==='Space'){spaceRef.current=false;setIsMoving(false);}};
    window.addEventListener('keydown',down);window.addEventListener('keyup',up);return()=>{window.removeEventListener('keydown',down);window.removeEventListener('keyup',up);};
  },[]);
  const beginPan=(event:React.PointerEvent)=>{
    if(event.button!==0&&event.button!==1)return;
    if((event.target as HTMLElement).closest('button,.schema-table,.relation-path'))return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current={kind:'pan',start:{x:event.clientX,y:event.clientY},view:viewRef.current,positions:{},moved:false};
    setIsMoving(true);
  };
  const beginDrag=(event:React.PointerEvent,table:Table)=>{
    if((event.target as HTMLElement).closest('button'))return;
    event.stopPropagation();if(event.button!==0)return;
    if(tool==='pan'||spaceRef.current){canvasRef.current?.setPointerCapture(event.pointerId);dragRef.current={kind:'pan',start:{x:event.clientX,y:event.clientY},view:viewRef.current,positions:{},moved:false};setIsMoving(true);return;}
    const additive=event.ctrlKey||event.metaKey;
    const ids=selectedIds.includes(table.id)?selectedIds:(additive?[...selectedIds,table.id]:[table.id]);
    if(!selectedIds.includes(table.id)||additive)props.onSelectTable(table.id,additive);
    const positions=Object.fromEntries(project.tables.filter(t=>ids.includes(t.id)).map(t=>[t.id,{x:t.x,y:t.y}]));
    canvasRef.current?.setPointerCapture(event.pointerId);
    dragRef.current={kind:'table',start:{x:event.clientX,y:event.clientY},view:viewRef.current,positions,moved:false};
  };
  const move=(event:React.PointerEvent)=>{
    const drag=dragRef.current;if(!drag)return;const dx=event.clientX-drag.start.x;const dy=event.clientY-drag.start.y;
    if(Math.abs(dx)+Math.abs(dy)>3)drag.moved=true;
    if(drag.kind==='pan')setView({...drag.view,x:drag.view.x+dx,y:drag.view.y+dy});
    else setOffsets(Object.fromEntries(Object.entries(drag.positions).map(([id,p])=>[id,{x:Math.round((p.x+dx/drag.view.scale)/8)*8,y:Math.round((p.y+dy/drag.view.scale)/8)*8}])));
  };
  const end=(event:React.PointerEvent)=>{
    const drag=dragRef.current;if(!drag)return;
    if(drag.kind==='table'&&drag.moved){const dx=event.clientX-drag.start.x;const dy=event.clientY-drag.start.y;props.onMove(Object.fromEntries(Object.entries(drag.positions).map(([id,p])=>[id,{x:Math.round((p.x+dx/drag.view.scale)/8)*8,y:Math.round((p.y+dy/drag.view.scale)/8)*8}])));}
    if(drag.kind==='pan'&&!drag.moved)props.onClearSelection();
    dragRef.current=null;setOffsets({});setIsMoving(false);
  };
  const handleColumn=(event:React.MouseEvent,tableId:string,columnId:string)=>{
    event.stopPropagation();if(tool==='relation'){if(!linkSource)setLinkSource({tableId,columnId});else if(linkSource.tableId!==tableId||linkSource.columnId!==columnId){props.onConnect(linkSource,{tableId,columnId});setLinkSource(null);setTool('select');}}else props.onSelectTable(tableId,event.ctrlKey||event.metaKey);
  };
  const b=contentBounds();const miniScale=Math.min(158/(b.maxX-b.minX+60),91/(b.maxY-b.minY+60));
  return <div ref={canvasRef} className={`diagram-canvas tool-${tool} ${isMoving?'is-panning':''}`} onPointerDown={beginPan} onPointerMove={move} onPointerUp={end} onPointerCancel={end} style={{backgroundPosition:`${view.x}px ${view.y}px`,backgroundSize:`${24*view.scale}px ${24*view.scale}px`}}>
    <div className="canvas-caption"><span className="caption-mark"/>MODELO RELACIONAL <span className="caption-divider">/</span> <span>{project.name}</span></div>
    {tool==='relation'&&<div className="canvas-instruction"><GitBranch size={15}/>{linkSource?'Clique no campo de destino (PK ou UNIQUE).':'Clique no campo de origem (chave estrangeira).'}<button onClick={()=>{setTool('select');setLinkSource(null);}}>Cancelar</button></div>}
    <div className="canvas-world" style={{transform:`translate(${view.x}px,${view.y}px) scale(${view.scale})`}}>
      <svg className="relations-svg" width="1" height="1" aria-label="Relacionamentos do banco de dados">
        <defs><marker id="fk-many" markerWidth="15" markerHeight="20" refX="1" refY="10" orient="auto-start-reverse"><path d="M 12 3 L 1 10 L 12 17 M 12 3 L 12 17" fill="none" stroke="context-stroke" strokeWidth="1.5"/></marker><marker id="fk-one" markerWidth="14" markerHeight="20" refX="12" refY="10" orient="auto"><path d="M 4 3 L 4 17 M 9 3 L 9 17" fill="none" stroke="context-stroke" strokeWidth="1.5"/></marker></defs>
        {project.relations.map(relation=>{
          const from=tableById.get(relation.fromTableId),to=tableById.get(relation.toTableId);if(!from||!to)return null;
          const fi=from.columns.findIndex(c=>c.id===relation.fromColumnId),ti=to.columns.findIndex(c=>c.id===relation.toColumnId);if(fi<0||ti<0)return null;
          let right=to.x>from.x+CARD_WIDTH/2;const same=from.id===to.id||Math.abs(from.x-to.x)<CARD_WIDTH/2;
          const sx=from.x+(right||same?CARD_WIDTH:0);const sy=from.y+HEADER_HEIGHT+fi*ROW_HEIGHT+ROW_HEIGHT/2;
          const tx=to.x+(right&&!same?0:CARD_WIDTH);const ty=to.y+HEADER_HEIGHT+ti*ROW_HEIGHT+ROW_HEIGHT/2;
          const bend=same?64:Math.max(48,Math.abs(tx-sx)*.46);
          let d=same?`M ${sx} ${sy} C ${Math.max(sx,tx)+bend} ${sy}, ${Math.max(sx,tx)+bend} ${ty}, ${tx} ${ty}`:`M ${sx} ${sy} C ${sx+(right?bend:-bend)} ${sy}, ${tx+(right?-bend:bend)} ${ty}, ${tx} ${ty}`;
          if(!same&&Math.abs(tx-sx)>CARD_WIDTH*1.3){
            const direction=right?1:-1;const lane=Math.min(from.y,to.y)-38;const exit=sx+direction*35;const enter=tx-direction*35;
            d=`M ${sx} ${sy} L ${exit-direction*8} ${sy} Q ${exit} ${sy} ${exit} ${sy-8} L ${exit} ${lane+8} Q ${exit} ${lane} ${exit+direction*8} ${lane} L ${enter-direction*8} ${lane} Q ${enter} ${lane} ${enter} ${lane+8} L ${enter} ${ty-8} Q ${enter} ${ty} ${enter+direction*8} ${ty} L ${tx} ${ty}`;
          }
          const active=relation.id===selectedRelationId||selectedIds.includes(from.id)||selectedIds.includes(to.id);
          const color=relation.id===selectedRelationId?'#ffc499':active?'#c58666':'#616b7b';
          return <g key={relation.id} className={`relation-path ${active?'active':''}`} tabIndex={0} role="button" aria-label={`${from.name}.${from.columns[fi].name} referencia ${to.name}.${to.columns[ti].name}`} onKeyDown={e=>{if(e.key==='Enter')props.onSelectRelation(relation.id);}} onClick={e=>{e.stopPropagation();props.onSelectRelation(relation.id);}}><path d={d} fill="none" stroke="transparent" strokeWidth="18"/><path d={d} fill="none" stroke={color} strokeWidth={active?1.8:1.4} markerStart={relation.kind==='one-to-many'?'url(#fk-many)':'url(#fk-one)'} markerEnd="url(#fk-one)"/><circle cx={sx} cy={sy} r="3" fill={color}/><circle cx={tx} cy={ty} r="3" fill={color}/><title>{relation.name} · {relation.kind==='one-to-many'?'N:1':'1:1'}</title></g>;
        })}
      </svg>
      {tables.map(table=><section key={table.id} data-table-id={table.id} className={`schema-table ${selectedIds.includes(table.id)?'selected':''}`} style={{left:table.x,top:table.y,width:CARD_WIDTH,'--table-color':table.color} as React.CSSProperties} aria-label={`Tabela ${table.name}`}>
        <div className="table-header" onPointerDown={e=>beginDrag(e,table)} onDoubleClick={()=>props.onSelectTable(table.id)}><span className="table-icon"><Table2 size={15}/></span><strong>{table.name}</strong><span className="table-count">{table.columns.length}</span><button className="table-menu-button" title={`Opções de ${table.name}`} onClick={e=>{e.stopPropagation();props.onTableMenu(table.id,e.clientX,e.clientY);}}><MoreHorizontal size={17}/></button></div>
        <div className="table-columns">{table.columns.map(column=>{
          const fk=project.relations.some(r=>r.fromTableId===table.id&&r.fromColumnId===column.id);
          return <button key={column.id} className={`table-column ${column.primaryKey?'is-pk':''} ${linkSource?.columnId===column.id&&linkSource.tableId===table.id?'link-source':''}`} onClick={e=>handleColumn(e,table.id,column.id)} title={`${column.name} · ${column.type}${column.length?'('+column.length+')':''}${column.nullable?' · Permite nulo':' · Obrigatório'}`}>
            <span className={`column-icon ${column.primaryKey?'pk':fk?'fk':''}`}>{column.primaryKey?<KeyRound size={13}/>:fk?<GitBranch size={13}/>:<Hash size={12}/>}</span><span className="column-name">{column.name}</span>{column.unique&&!column.primaryKey&&<span className="unique-dot" title="Único">U</span>}<span className="column-type">{column.type.toLowerCase()}{column.type==='VARCHAR'&&column.length?`(${column.length})`:''}</span><span className={`column-null ${column.nullable?'nullable':''}`}>{column.nullable?'○':'●'}</span><span className="column-port"/>
          </button>;
        })}</div>
        <button className="table-add-field" onClick={()=>props.onAddColumn(table.id)}><Plus size={13}/>Adicionar campo</button>
      </section>)}
    </div>
    {!tables.length&&<div className="empty-canvas"><div className="empty-canvas-icon"><Table2 size={32}/><Plus size={17}/></div><h2>Espaço para a próxima ideia.</h2><p>Descreva seu aplicativo no assistente<br/>ou comece criando uma tabela.</p><button className="button primary" onClick={props.onAddTable}><Plus size={16}/>Criar primeira tabela</button></div>}
    <div className="canvas-legend"><span><KeyRound size={12}/>Chave primária</span><span><GitBranch size={12}/>Chave estrangeira</span></div>
    <div className="diagram-tools" role="toolbar" aria-label="Ferramentas do diagrama">
      <button className={tool==='select'?'active':''} title="Selecionar (V)" aria-label="Selecionar" onClick={()=>{setTool('select');setLinkSource(null);}}><MousePointer2 size={17}/></button>
      <button className={tool==='pan'?'active':''} title="Mover diagrama (H ou Espaço)" aria-label="Mover diagrama" onClick={()=>{setTool('pan');setLinkSource(null);}}><Hand size={17}/></button>
      <button className={tool==='relation'?'active':''} title="Conectar campos (R)" aria-label="Conectar campos" onClick={()=>setTool('relation')}><GitBranch size={18}/></button>
      <span className="tool-separator"/>
      <button title="Adicionar tabela" aria-label="Adicionar tabela" onClick={props.onAddTable}><Plus size={20}/></button>
      <button title="Organizar tabelas" aria-label="Organizar tabelas" onClick={props.onLayout}><LayoutGrid size={16}/></button>
      <span className="tool-separator"/>
      <button disabled={!props.canUndo} title="Desfazer (Ctrl+Z)" aria-label="Desfazer" onClick={props.onUndo}><Undo2 size={17}/></button>
      <button disabled={!props.canRedo} title="Refazer (Ctrl+Shift+Z)" aria-label="Refazer" onClick={props.onRedo}><Redo2 size={17}/></button>
      <span className="tool-separator"/>
      <button title="Diminuir zoom" aria-label="Diminuir zoom" onClick={()=>zoomAt(1/1.2)}><Minus size={16}/></button>
      <button className="zoom-value" title="Restaurar zoom a 100%" onClick={()=>zoomAt(1/view.scale)}>{Math.round(view.scale*100)}%</button>
      <button title="Aumentar zoom" aria-label="Aumentar zoom" onClick={()=>zoomAt(1.2)}><Plus size={16}/></button>
      <button title="Ajustar diagrama à tela (1)" aria-label="Ajustar à tela" onClick={fit}><Maximize size={16}/></button>
    </div>
    <div className="minimap-container">
      {showMap&&<button className="minimap" title="Clique para navegar pelo diagrama" onClick={event=>{const rect=event.currentTarget.getBoundingClientRect();const x=((event.clientX-rect.left)*182/rect.width-12)/miniScale+b.minX;const y=((event.clientY-rect.top)*115/rect.height-12)/miniScale+b.minY;setView(v=>({...v,x:bounds.width/2-x*v.scale,y:bounds.height/2-y*v.scale}));}}><svg width="182" height="115" viewBox="0 0 182 115" aria-label="Minimapa">{tables.map(t=><rect key={t.id} x={(t.x-b.minX)*miniScale+12} y={(t.y-b.minY)*miniScale+12} width={CARD_WIDTH*miniScale} height={getTableHeight(t)*miniScale} rx="2" fill={t.color} opacity={selectedIds.includes(t.id)?'.85':'.35'}/>)}<rect x={(-view.x/view.scale-b.minX)*miniScale+12} y={(-view.y/view.scale-b.minY)*miniScale+12} width={bounds.width/view.scale*miniScale} height={bounds.height/view.scale*miniScale} fill="#ffffff05" stroke="#d7dadc55" strokeWidth="1" rx="3"/></svg></button>}
      <button className="minimap-toggle" title="Mostrar ou ocultar minimapa" aria-label="Mostrar ou ocultar minimapa" onClick={()=>setShowMap(!showMap)}><MapIcon size={14}/></button>
    </div>
    <div className="canvas-tip"><Crosshair size={12}/>Espaço para mover · Ctrl + scroll para zoom</div>
  </div>;
}
