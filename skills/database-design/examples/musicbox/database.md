# Musicbox

Uma plataforma de música com usuários, playlists, artistas, álbuns e faixas. Cada usuário cria playlists e organiza suas músicas favoritas.

**Banco:** PostgreSQL
**Estrutura:** 6 tabelas · 6 relações

Os tipos e padrões SQL abaixo correspondem ao banco selecionado. Valores padrão inválidos são preservados com a indicação "Inválido no modelo".

## `users`

Pessoas que criam e organizam suas playlists.

| Campo | Tipo | PK | Único | Nulo | Auto | Padrão SQL | Descrição |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `id` | `UUID` | Sim | Sim | Não |  | `gen_random_uuid()` |  |
| `name` | `VARCHAR(255)` |  |  | Não |  | — |  |
| `email` | `VARCHAR(255)` |  | Sim | Não |  | — |  |
| `avatar_url` | `TEXT` |  |  | Sim |  | — |  |
| `created_at` | `TIMESTAMP` |  |  | Não |  | `CURRENT_TIMESTAMP` |  |

## `playlists`

Coleções de músicas criadas pelos usuários.

| Campo | Tipo | PK | Único | Nulo | Auto | Padrão SQL | Descrição |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `id` | `UUID` | Sim | Sim | Não |  | `gen_random_uuid()` |  |
| `user_id` | `UUID` |  |  | Não |  | — |  |
| `name` | `VARCHAR(255)` |  |  | Não |  | — |  |
| `description` | `TEXT` |  |  | Sim |  | — |  |
| `is_public` | `BOOLEAN` |  |  | Não |  | `TRUE` |  |
| `created_at` | `TIMESTAMP` |  |  | Não |  | `CURRENT_TIMESTAMP` |  |

## `playlist_tracks`

Tabela intermediária que organiza as músicas de cada playlist.

| Campo | Tipo | PK | Único | Nulo | Auto | Padrão SQL | Descrição |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `playlist_id` | `UUID` | Sim |  | Não |  | — |  |
| `track_id` | `UUID` | Sim |  | Não |  | — |  |
| `position` | `INTEGER` |  |  | Não |  | `0` |  |
| `added_at` | `TIMESTAMP` |  |  | Não |  | `CURRENT_TIMESTAMP` |  |

### Índices

| Nome | Campos | Único |
| --- | --- | --- |
| `uq_playlist_tracks_position` | `playlist_id`, `position` | Sim |

## `artists`

Artistas responsáveis pelos álbuns e pelas faixas.

| Campo | Tipo | PK | Único | Nulo | Auto | Padrão SQL | Descrição |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `id` | `UUID` | Sim | Sim | Não |  | `gen_random_uuid()` |  |
| `name` | `VARCHAR(255)` |  |  | Não |  | — |  |
| `bio` | `TEXT` |  |  | Sim |  | — |  |
| `image_url` | `TEXT` |  |  | Sim |  | — |  |

## `albums`

Álbuns publicados por cada artista.

| Campo | Tipo | PK | Único | Nulo | Auto | Padrão SQL | Descrição |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `id` | `UUID` | Sim | Sim | Não |  | `gen_random_uuid()` |  |
| `artist_id` | `UUID` |  |  | Não |  | — |  |
| `title` | `VARCHAR(255)` |  |  | Não |  | — |  |
| `release_date` | `DATE` |  |  | Sim |  | — |  |
| `cover_url` | `TEXT` |  |  | Sim |  | — |  |

## `tracks`

Catálogo de músicas disponíveis.

| Campo | Tipo | PK | Único | Nulo | Auto | Padrão SQL | Descrição |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `id` | `UUID` | Sim | Sim | Não |  | `gen_random_uuid()` |  |
| `album_id` | `UUID` |  |  | Não |  | — |  |
| `artist_id` | `UUID` |  |  | Não |  | — |  |
| `title` | `VARCHAR(255)` |  |  | Não |  | — |  |
| `duration_seconds` | `INTEGER` |  |  | Não |  | — |  |
| `audio_url` | `TEXT` |  |  | Não |  | — |  |
| `created_at` | `TIMESTAMP` |  |  | Não |  | `CURRENT_TIMESTAMP` |  |

## Relacionamentos

| Nome | Origem (FK) | Destino | Cardinalidade | ON DELETE | ON UPDATE |
| --- | --- | --- | --- | --- | --- |
| `fk_playlists_user_id` | `playlists.user_id` | `users.id` | N:1 | CASCADE | CASCADE |
| `fk_playlist_tracks_playlist_id` | `playlist_tracks.playlist_id` | `playlists.id` | N:1 | CASCADE | CASCADE |
| `fk_playlist_tracks_track_id` | `playlist_tracks.track_id` | `tracks.id` | N:1 | CASCADE | CASCADE |
| `fk_albums_artist_id` | `albums.artist_id` | `artists.id` | N:1 | RESTRICT | CASCADE |
| `fk_tracks_album_id` | `tracks.album_id` | `albums.id` | N:1 | RESTRICT | CASCADE |
| `fk_tracks_artist_id` | `tracks.artist_id` | `artists.id` | N:1 | RESTRICT | CASCADE |

---

Exportado pelo Schema Studio. Uma relação N:N é modelada com tabela intermediária. As relações do editor usam uma coluna por chave estrangeira.
