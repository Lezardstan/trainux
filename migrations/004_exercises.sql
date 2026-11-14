-- Test live : exercices du terminal simulé et tentatives des joueurs.
-- setup, checks, hints et solution sont du JSON décrivant des données (fichiers, comptes,
-- conditions). Rien n'y est exécutable : le serveur les lit, il ne les évalue jamais comme du code.

CREATE TABLE exercises (
  id           INTEGER PRIMARY KEY,
  slug         TEXT    NOT NULL UNIQUE CHECK (length(slug) BETWEEN 1 AND 40),
  category_id  INTEGER NOT NULL REFERENCES categories (id) ON DELETE RESTRICT,
  level_id     INTEGER NOT NULL REFERENCES levels (id) ON DELETE RESTRICT,
  title_fr     TEXT    NOT NULL,
  title_en     TEXT    NOT NULL,
  statement_fr TEXT    NOT NULL,
  statement_en TEXT    NOT NULL,
  setup        TEXT    NOT NULL CHECK (json_valid(setup)),
  checks       TEXT    NOT NULL CHECK (json_valid(checks)),
  hints        TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(hints)),
  solution     TEXT    NOT NULL CHECK (json_valid(solution)),
  enabled      INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  source       TEXT    NOT NULL DEFAULT 'admin' CHECK (source IN ('seed', 'import', 'admin')),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
) STRICT;
CREATE INDEX exercises_pick ON exercises (category_id, level_id, enabled);

CREATE TABLE exercise_attempts (
  id          INTEGER PRIMARY KEY,
  game_id     INTEGER NOT NULL REFERENCES games (id) ON DELETE CASCADE,
  exercise_id INTEGER REFERENCES exercises (id) ON DELETE SET NULL,
  success     INTEGER NOT NULL CHECK (success IN (0, 1)),
  commands    INTEGER NOT NULL CHECK (commands >= 0),
  hints_used  INTEGER NOT NULL DEFAULT 0 CHECK (hints_used >= 0),
  points      INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  finished_at INTEGER NOT NULL
) STRICT;
CREATE INDEX exercise_attempts_game ON exercise_attempts (game_id);
