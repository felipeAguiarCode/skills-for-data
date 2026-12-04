# Editor visual e continuidade

`diagram.html` contém os estilos, JavaScript e modelo inicial em um único arquivo.
Abra-o em um navegador moderno com JavaScript habilitado. Não há CDN, API de IA,
servidor, login ou chave adicional no editor. A geração por linguagem natural é
feita pelo Claude Code antes ou depois da edição visual.

## Operações

| Área | Operações implementadas |
| --- | --- |
| Canvas | Arrastar tabelas, pan, zoom, ajustar à tela, organizar, multisseleção |
| Tabela | Criar, renomear, descrever, colorir, duplicar ou excluir |
| Colunas | Adicionar, reordenar, remover; editar nome, tipo, tamanho, PK, UNIQUE, nulo, identidade, default e comentário |
| Índices | Criar e editar índices simples/compostos, inclusive únicos |
| Relações | Ligar campos, editar origem/destino, 1:N/1:1 e ações ON DELETE/UPDATE |
| Histórico | Desfazer/refazer alterações da sessão |
| SQL | Trocar PostgreSQL/MySQL/SQLite, validar, copiar e baixar o DDL |
| Documentação | Consultar dicionário de dados e baixar Markdown |
| Arquivos | Importar JSON; exportar JSON, HTML, SQL e Markdown |

N:N é exibido por uma tabela associativa e dois relacionamentos. Selecione uma
tabela para abrir Propriedades. O menu de contexto também permite adicionar
campo, duplicar, conectar ou excluir. Excluir tabela remove as relações ligadas
a ela; a operação pode ser desfeita durante a sessão.

## Salvar corretamente

O salvamento automático usa armazenamento do navegador. Ele **não altera** o
arquivo HTML original nem o `schema.json` no projeto. O aviso de armazenamento
indisponível orienta a exportar JSON. Copiar o HTML original para outra máquina
leva somente o snapshot incorporado originalmente.

- Para continuar no Claude Code: **Exportar → Projeto JSON**.
- Para transportar o editor com suas alterações: **Exportar → HTML interativo**.
- Para obter o DDL atual: **Gerar SQL → Baixar SQL**.
- Para enviar a próxima alteração: descreva-a no painel Claude Code e clique
  **Exportar JSON + copiar pedido**. Coloque o JSON baixado no projeto e cole o
  pedido no Claude Code. O pedido também aparece em uma caixa de texto com a opção
  **Baixar pedido .txt**; se o clipboard for bloqueado, o TXT é baixado automaticamente.

IDs internos e posições são preservados ao importar JSON. Uma cópia local mais
recente do mesmo projeto pode ser restaurada ao reabrir um HTML antigo. Mantenha
`updatedAt` correto ao gerar uma revisão, para distinguir versões.

`extract --html` lê apenas o snapshot JSON incorporado, sem executar o HTML.
Não consegue acessar mudanças salvas exclusivamente no navegador. Peça o JSON
exportado ou um HTML reexportado quando forem necessárias alterações recentes.

## Verificação visual mínima de uma entrega

Quando houver navegador disponível, confirme o título do projeto, contagem de
tabelas e ausência de erros de renderização. Selecione uma tabela e confira os
campos, abra a aba SQL e mude o dialeto se essa mudança fizer parte do pedido.
Se testar uma edição/exportação, faça-a numa cópia de teste e revalide o JSON
baixado com a CLI. Não altere a entrega do usuário apenas para demonstrar um botão.

O editor aceita drafts temporariamente inválidos. O botão de geração do SQL
exibe os problemas e bloqueia o DDL até corrigir os erros. Exportar JSON continua
disponível para não perder o trabalho.
