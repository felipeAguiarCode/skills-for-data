# Musicbox — exemplo de modelagem

## Escopo

Aplicativo de música com pessoas, playlists, faixas, artistas e álbuns. O exemplo
contém seis tabelas e seis relações. O dialeto principal é PostgreSQL; os arquivos
`../musicbox.mysql.sql` e `../musicbox.sqlite.sql` mostram a geração para outros
bancos a partir do mesmo modelo.

## Regras representadas

- `users` identifica os proprietários de playlists; o e-mail é único.
- Cada playlist tem um proprietário. Excluir o proprietário remove suas playlists
  e, por cascata, a associação às faixas; não remove o catálogo musical.
- `playlist_tracks` resolve o vínculo N:N entre playlists e faixas.
- A PK composta `(playlist_id, track_id)` impede repetir uma faixa na playlist.
- O índice único `(playlist_id, position)` impede duas faixas na mesma posição.
- Artistas, álbuns e faixas têm identidades próprias. FKs preservam o catálogo.
- A exclusão de artistas ou álbuns referenciados é restrita.

## Premissas e limites

A aplicação gerencia login, autorização, upload de áudio e reprodução; nenhum
serviço desse tipo é criado pelo exemplo. Posições contíguas, duração positiva e
validação de formatos ficam a cargo da aplicação, pois o editor não implementa
CHECKs personalizados. A faixa pode indicar artista diferente do artista do álbum,
como em uma participação; uma regra mais restrita precisa ser modelada conforme
os requisitos do aplicativo real.

## Como explorar

Abra `diagram.html`, clique em **playlists** e edite campos no painel de
propriedades. Consulte **SQL** e **Documentação**. Depois de editar, use
**Exportar → Projeto JSON** para continuar com o Claude Code. Salvar no navegador
não atualiza os arquivos de origem.

O SQL cria a estrutura em um banco vazio. Não é uma migração. A validação da CLI
verifica as restrições suportadas; não prova todas as regras de negócio.
