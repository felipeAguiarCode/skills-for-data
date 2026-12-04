# Modelagem a partir de requisitos

O Claude interpreta o pedido e toma decisões de modelagem. A CLI valida um JSON explícito e gera artefatos determinísticos; ela não interpreta linguagem natural.

## 1. Obter o contexto suficiente

Leia a transcrição ou descrição completa. Quando existir projeto, examine os arquivos relevantes de schema, migrations, ORM e requisitos antes de criar um modelo concorrente. Use caminhos informados ou encontrados no repositório; não procure credenciais nem abra arquivos de segredos para modelar tabelas.

Registre em `requirements.md`: objetivo, entidades, ações principais, regras de integridade, dialeto, fontes lidas, suposições e requisitos fora do alcance do editor. Diferencie o que o usuário pediu do que foi inferido. Use o dialeto do projeto ou o solicitado; sem indicação, use PostgreSQL e declare a escolha.

Avance com suposições reversíveis. Pergunte somente quando uma resposta muda materialmente a integridade ou o escopo e não pode ser inferida: uma música pode se repetir na mesma playlist? Um pedido pode conter vendedores diferentes? Uma exclusão deve preservar histórico? Não transforme esses exemplos em um questionário obrigatório.

## 2. Derivar as entidades e as regras

- Crie uma tabela por entidade com identidade e ciclo de vida próprios. Repita valores de domínio em tabelas de referência quando houver atributos ou administração próprios.
- Separe atributos repetíveis em tabelas filhas. Use JSON para dados flexíveis quando a escolha for deliberada; não esconda relações importantes em arrays ou texto.
- Use nomes consistentes, preferencialmente `snake_case` em inglês, conforme o repositório. Nome de coluna e ID interno são conceitos diferentes.
- Dê a cada tabela uma chave primária adequada. UUID é uma opção, não uma obrigação. Preserve chaves existentes; não substitua uma chave natural ou composta sem motivo.
- Derive `NOT NULL`, `UNIQUE`, valores padrão e índices das regras concretas. Não torne todo campo único ou indexado.
- Represente dinheiro com `DECIMAL(p,s)` e moeda explícita quando houver múltiplas moedas. Em SQLite, documente a afinidade numérica; se a exatidão for indispensável, considere valores inteiros em unidades mínimas e explique a unidade.
- Para eventos temporais, explicite a política de fuso e o significado dos campos. O mapeamento de `TIMESTAMPTZ` para MySQL/SQLite não preserva sozinho todas as semânticas de PostgreSQL.
- Armazene snapshots quando o histórico exige imutabilidade, como `unit_price` em itens de pedido. Uma FK para o preço atual do produto não preserva o valor da compra.
- Para autenticação própria, modele um hash de senha quando necessário; nunca senha em texto. Para autenticação terceirizada, modele a identidade do provedor conforme o sistema existente. Não invente tokens ou dados pessoais reais para exemplos.

## 3. Relacionamentos e cardinalidade

| Regra | Representação |
| --- | --- |
| Um usuário possui várias playlists | `playlists.user_id` aponta para `users.id`; `kind: one-to-many` |
| Uma entidade possui no máximo um perfil | FK no perfil com `kind: one-to-one`; o gerador adiciona unicidade na FK |
| Músicas pertencem a várias playlists | Tabela `playlist_tracks` com duas FKs simples |
| Referência opcional | `nullable: true` na coluna filha; a linha do diagrama continua representando a FK |
| Exclusão torna a referência vazia | `SET NULL` exige coluna filha anulável, fora da PK |
| Exclusão preserva o histórico | Prefira `RESTRICT`/`NO ACTION` ou política de desativação explicitamente modelada |
| Filho pertence integralmente ao ciclo de vida do pai | `CASCADE` pode ser apropriado; justifique a decisão |

A direção do JSON é sempre **filho → pai**: `fromTableId/fromColumnId` contém a FK; `toTableId/toColumnId` contém a chave referenciada. `one-to-many` significa N:1 quando lido nessa direção. Uma FK obrigatória obriga cada filho a ter um pai; não obriga cada pai a ter filhos. `one-to-one` impõe no máximo um filho por valor de FK; a obrigatoriedade de existir um filho para todo pai requer outra regra.

Para `playlist_tracks`, decida se a mesma faixa pode se repetir. Sem repetição, use PK ou UNIQUE em `(playlist_id, track_id)`. Com repetição, dê identidade própria à ocorrência. Se a posição deve ser exclusiva na playlist, adicione UNIQUE em `(playlist_id, position)`; `position` globalmente única estaria errada. Documente a estratégia de reordenação na aplicação.

## 4. Índices e limites de integridade

Modele índices compostos na ordem das consultas relevantes e unicidade composta nas regras de negócio. O gerador adiciona índices para FKs simples quando não encontra cobertura pela primeira coluna de uma chave/índice. Isso não substitui análise de planos de consulta.

O editor suporta PKs e índices compostos, mas apenas **FKs de uma coluna**. Duas FKs independentes não equivalem a uma FK composta. Em multi-tenant, `tenant_id → tenants.id` e `project_id → projects.id` não impedem uma linha de apontar para um projeto de outro tenant. Registre o requisito pendente; não declare isolamento assegurado.

CHECK, ENUM nativo, índices parciais/por expressão, triggers, views, procedures, RLS, grants, extensões, collation por coluna e FKs compostas não fazem parte deste formato. Não invente propriedades JSON para essas capacidades. Se forem necessárias, explique a limitação e proponha uma extensão ou um SQL adicional revisável, separado do SQL gerado. Deixe claro que esse complemento não será editável nem preservado automaticamente no HTML. Nunca reduza uma exigência de integridade silenciosamente.

## 5. Evoluir um modelo existente

Use o JSON exportado mais recente como fonte. Preserve IDs, posições, cores, nomes, comentários e restrições não afetados. Renomear uma coluna não exige gerar outro ID. Adicionar um objeto exige ID novo e único em todo o projeto. Remover um campo exige revisar suas FKs e índices; não deixe referências quebradas.

Antes de substituir arquivos, compare o modelo anterior com o proposto. Documente mudanças relevantes em `changes.md` quando fizer sentido. Valide, regenere os artefatos e informe exatamente quais requisitos continuam pendentes. O SQL exportado cria uma estrutura em banco vazio; ele não representa uma migration incremental nem a autorização para executar DDL em um banco real.
