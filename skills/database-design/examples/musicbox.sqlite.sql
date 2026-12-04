-- Musicbox · Schema Studio
-- Banco: SQLite 3
-- Script de criação. Execute em um banco vazio; este arquivo não é uma migração.
-- UUID, datas e JSON são armazenados como TEXT; booleanos como INTEGER.
PRAGMA foreign_keys = ON;
BEGIN;

-- Pessoas que criam e organizam suas playlists.
CREATE TABLE "users" (
  "id" TEXT NOT NULL DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',(random() & 3)+1,1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "name" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "avatar_url" TEXT,
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "pk_users" PRIMARY KEY ("id"),
  CONSTRAINT "uq_users_email" UNIQUE ("email")
);

-- Coleções de músicas criadas pelos usuários.
CREATE TABLE "playlists" (
  "id" TEXT NOT NULL DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',(random() & 3)+1,1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "user_id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT,
  "is_public" INTEGER NOT NULL DEFAULT 1,
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "pk_playlists" PRIMARY KEY ("id"),
  CONSTRAINT "fk_playlists_user_id" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- Tabela intermediária que organiza as músicas de cada playlist.
CREATE TABLE "playlist_tracks" (
  "playlist_id" TEXT NOT NULL,
  "track_id" TEXT NOT NULL,
  "position" INTEGER NOT NULL DEFAULT 0,
  "added_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "pk_playlist_tracks" PRIMARY KEY ("playlist_id", "track_id"),
  CONSTRAINT "fk_playlist_tracks_playlist_id" FOREIGN KEY ("playlist_id") REFERENCES "playlists" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "fk_playlist_tracks_track_id" FOREIGN KEY ("track_id") REFERENCES "tracks" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- Artistas responsáveis pelos álbuns e pelas faixas.
CREATE TABLE "artists" (
  "id" TEXT NOT NULL DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',(random() & 3)+1,1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "name" TEXT NOT NULL,
  "bio" TEXT,
  "image_url" TEXT,
  CONSTRAINT "pk_artists" PRIMARY KEY ("id")
);

-- Álbuns publicados por cada artista.
CREATE TABLE "albums" (
  "id" TEXT NOT NULL DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',(random() & 3)+1,1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "artist_id" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "release_date" TEXT,
  "cover_url" TEXT,
  CONSTRAINT "pk_albums" PRIMARY KEY ("id"),
  CONSTRAINT "fk_albums_artist_id" FOREIGN KEY ("artist_id") REFERENCES "artists" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- Catálogo de músicas disponíveis.
CREATE TABLE "tracks" (
  "id" TEXT NOT NULL DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',(random() & 3)+1,1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "album_id" TEXT NOT NULL,
  "artist_id" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "duration_seconds" INTEGER NOT NULL,
  "audio_url" TEXT NOT NULL,
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "pk_tracks" PRIMARY KEY ("id"),
  CONSTRAINT "fk_tracks_album_id" FOREIGN KEY ("album_id") REFERENCES "albums" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "fk_tracks_artist_id" FOREIGN KEY ("artist_id") REFERENCES "artists" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- Índices
CREATE INDEX "idx_playlists_user_id" ON "playlists" ("user_id");
CREATE UNIQUE INDEX "uq_playlist_tracks_position" ON "playlist_tracks" ("playlist_id", "position");
CREATE INDEX "idx_playlist_tracks_track_id" ON "playlist_tracks" ("track_id");
CREATE INDEX "idx_albums_artist_id" ON "albums" ("artist_id");
CREATE INDEX "idx_tracks_album_id" ON "tracks" ("album_id");
CREATE INDEX "idx_tracks_artist_id" ON "tracks" ("artist_id");

COMMIT;
