-- Musicbox · Schema Studio
-- Banco: MySQL 8.0.13+
-- Script de criação. Execute em um banco vazio; este arquivo não é uma migração.
-- Requer InnoDB; DDL no MySQL não é revertido por uma transação.
SET NAMES utf8mb4;

-- Pessoas que criam e organizam suas playlists.
CREATE TABLE `users` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `name` VARCHAR(255) NOT NULL,
  `email` VARCHAR(255) NOT NULL,
  `avatar_url` TEXT,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  CONSTRAINT `uq_users_email` UNIQUE (`email`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Pessoas que criam e organizam suas playlists.';

-- Coleções de músicas criadas pelos usuários.
CREATE TABLE `playlists` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `user_id` CHAR(36) NOT NULL,
  `name` VARCHAR(255) NOT NULL,
  `description` TEXT,
  `is_public` BOOLEAN NOT NULL DEFAULT TRUE,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Coleções de músicas criadas pelos usuários.';

-- Tabela intermediária que organiza as músicas de cada playlist.
CREATE TABLE `playlist_tracks` (
  `playlist_id` CHAR(36) NOT NULL,
  `track_id` CHAR(36) NOT NULL,
  `position` INTEGER NOT NULL DEFAULT 0,
  `added_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`playlist_id`, `track_id`),
  UNIQUE INDEX `uq_playlist_tracks_position` (`playlist_id`, `position`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Tabela intermediária que organiza as músicas de cada playlist.';

-- Artistas responsáveis pelos álbuns e pelas faixas.
CREATE TABLE `artists` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `name` VARCHAR(255) NOT NULL,
  `bio` TEXT,
  `image_url` TEXT,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Artistas responsáveis pelos álbuns e pelas faixas.';

-- Álbuns publicados por cada artista.
CREATE TABLE `albums` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `artist_id` CHAR(36) NOT NULL,
  `title` VARCHAR(255) NOT NULL,
  `release_date` DATE,
  `cover_url` TEXT,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Álbuns publicados por cada artista.';

-- Catálogo de músicas disponíveis.
CREATE TABLE `tracks` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `album_id` CHAR(36) NOT NULL,
  `artist_id` CHAR(36) NOT NULL,
  `title` VARCHAR(255) NOT NULL,
  `duration_seconds` INTEGER NOT NULL,
  `audio_url` TEXT NOT NULL,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Catálogo de músicas disponíveis.';

-- Índices
CREATE INDEX `idx_playlists_user_id` ON `playlists` (`user_id`);
CREATE INDEX `idx_playlist_tracks_track_id` ON `playlist_tracks` (`track_id`);
CREATE INDEX `idx_albums_artist_id` ON `albums` (`artist_id`);
CREATE INDEX `idx_tracks_album_id` ON `tracks` (`album_id`);
CREATE INDEX `idx_tracks_artist_id` ON `tracks` (`artist_id`);

-- Relações adicionadas depois das tabelas para aceitar dependências circulares.
ALTER TABLE `playlists` ADD CONSTRAINT `fk_playlists_user_id` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `playlist_tracks` ADD CONSTRAINT `fk_playlist_tracks_playlist_id` FOREIGN KEY (`playlist_id`) REFERENCES `playlists` (`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `playlist_tracks` ADD CONSTRAINT `fk_playlist_tracks_track_id` FOREIGN KEY (`track_id`) REFERENCES `tracks` (`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `albums` ADD CONSTRAINT `fk_albums_artist_id` FOREIGN KEY (`artist_id`) REFERENCES `artists` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE `tracks` ADD CONSTRAINT `fk_tracks_album_id` FOREIGN KEY (`album_id`) REFERENCES `albums` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE `tracks` ADD CONSTRAINT `fk_tracks_artist_id` FOREIGN KEY (`artist_id`) REFERENCES `artists` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
