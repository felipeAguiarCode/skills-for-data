-- Musicbox · Schema Studio
-- Banco: PostgreSQL
-- Script de criação. Execute em um banco vazio; este arquivo não é uma migração.
SET standard_conforming_strings = on;
BEGIN;

-- Pessoas que criam e organizam suas playlists.
CREATE TABLE "users" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "name" VARCHAR(255) NOT NULL,
  "email" VARCHAR(255) NOT NULL,
  "avatar_url" TEXT,
  "created_at" TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "pk_users" PRIMARY KEY ("id"),
  CONSTRAINT "uq_users_email" UNIQUE ("email")
);

-- Coleções de músicas criadas pelos usuários.
CREATE TABLE "playlists" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "name" VARCHAR(255) NOT NULL,
  "description" TEXT,
  "is_public" BOOLEAN NOT NULL DEFAULT TRUE,
  "created_at" TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "pk_playlists" PRIMARY KEY ("id")
);

-- Tabela intermediária que organiza as músicas de cada playlist.
CREATE TABLE "playlist_tracks" (
  "playlist_id" UUID NOT NULL,
  "track_id" UUID NOT NULL,
  "position" INTEGER NOT NULL DEFAULT 0,
  "added_at" TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "pk_playlist_tracks" PRIMARY KEY ("playlist_id", "track_id")
);

-- Artistas responsáveis pelos álbuns e pelas faixas.
CREATE TABLE "artists" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "name" VARCHAR(255) NOT NULL,
  "bio" TEXT,
  "image_url" TEXT,
  CONSTRAINT "pk_artists" PRIMARY KEY ("id")
);

-- Álbuns publicados por cada artista.
CREATE TABLE "albums" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "artist_id" UUID NOT NULL,
  "title" VARCHAR(255) NOT NULL,
  "release_date" DATE,
  "cover_url" TEXT,
  CONSTRAINT "pk_albums" PRIMARY KEY ("id")
);

-- Catálogo de músicas disponíveis.
CREATE TABLE "tracks" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "album_id" UUID NOT NULL,
  "artist_id" UUID NOT NULL,
  "title" VARCHAR(255) NOT NULL,
  "duration_seconds" INTEGER NOT NULL,
  "audio_url" TEXT NOT NULL,
  "created_at" TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "pk_tracks" PRIMARY KEY ("id")
);

-- Índices
CREATE INDEX "idx_playlists_user_id" ON "playlists" ("user_id");
CREATE UNIQUE INDEX "uq_playlist_tracks_position" ON "playlist_tracks" ("playlist_id", "position");
CREATE INDEX "idx_playlist_tracks_track_id" ON "playlist_tracks" ("track_id");
CREATE INDEX "idx_albums_artist_id" ON "albums" ("artist_id");
CREATE INDEX "idx_tracks_album_id" ON "tracks" ("album_id");
CREATE INDEX "idx_tracks_artist_id" ON "tracks" ("artist_id");

-- Relações adicionadas depois das tabelas para aceitar dependências circulares.
ALTER TABLE "playlists" ADD CONSTRAINT "fk_playlists_user_id" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "playlist_tracks" ADD CONSTRAINT "fk_playlist_tracks_playlist_id" FOREIGN KEY ("playlist_id") REFERENCES "playlists" ("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "playlist_tracks" ADD CONSTRAINT "fk_playlist_tracks_track_id" FOREIGN KEY ("track_id") REFERENCES "tracks" ("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "albums" ADD CONSTRAINT "fk_albums_artist_id" FOREIGN KEY ("artist_id") REFERENCES "artists" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "tracks" ADD CONSTRAINT "fk_tracks_album_id" FOREIGN KEY ("album_id") REFERENCES "albums" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "tracks" ADD CONSTRAINT "fk_tracks_artist_id" FOREIGN KEY ("artist_id") REFERENCES "artists" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Documentação
COMMENT ON TABLE "users" IS 'Pessoas que criam e organizam suas playlists.';
COMMENT ON TABLE "playlists" IS 'Coleções de músicas criadas pelos usuários.';
COMMENT ON TABLE "playlist_tracks" IS 'Tabela intermediária que organiza as músicas de cada playlist.';
COMMENT ON TABLE "artists" IS 'Artistas responsáveis pelos álbuns e pelas faixas.';
COMMENT ON TABLE "albums" IS 'Álbuns publicados por cada artista.';
COMMENT ON TABLE "tracks" IS 'Catálogo de músicas disponíveis.';

COMMIT;
