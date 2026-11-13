-- Schéma initial (V1). Dates en secondes Unix. Tables STRICT : types vérifiés par SQLite.

CREATE TABLE users (
  id                   INTEGER PRIMARY KEY,
  username             TEXT    NOT NULL COLLATE NOCASE UNIQUE
                       CHECK (length(username) BETWEEN 3 AND 32),
  password_hash        TEXT    NOT NULL,
  role                 TEXT    NOT NULL CHECK (role IN ('admin', 'user')),
  locale               TEXT    NOT NULL DEFAULT 'fr' CHECK (locale IN ('fr', 'en')),
  must_change_password INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0, 1)),
  disabled             INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1)),
  failed_logins        INTEGER NOT NULL DEFAULT 0 CHECK (failed_logins >= 0),
  locked_until         INTEGER,
  terminal_prefs       TEXT    NOT NULL DEFAULT '{}' CHECK (json_valid(terminal_prefs)),
  created_at           INTEGER NOT NULL,
  last_login_at        INTEGER
) STRICT;

-- Seul le hachage de l'identifiant de session est stocké.
-- user_id vide = invité. scope sépare les sessions du site et de la console admin.
CREATE TABLE sessions (
  id_hash      TEXT    PRIMARY KEY CHECK (length(id_hash) = 64),
  scope        TEXT    NOT NULL CHECK (scope IN ('web', 'admin')),
  user_id      INTEGER REFERENCES users (id) ON DELETE CASCADE,
  data         TEXT    NOT NULL DEFAULT '{}' CHECK (json_valid(data)),
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL
) STRICT;
CREATE INDEX sessions_expires ON sessions (expires_at);
CREATE INDEX sessions_user ON sessions (user_id);

CREATE TABLE categories (
  id       INTEGER PRIMARY KEY,
  slug     TEXT    NOT NULL UNIQUE CHECK (length(slug) BETWEEN 1 AND 40),
  name_fr  TEXT    NOT NULL,
  name_en  TEXT    NOT NULL,
  position INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE levels (
  id                   INTEGER PRIMARY KEY,
  slug                 TEXT    NOT NULL UNIQUE CHECK (length(slug) BETWEEN 1 AND 40),
  name_fr              TEXT    NOT NULL,
  name_en              TEXT    NOT NULL,
  rank                 INTEGER NOT NULL UNIQUE CHECK (rank >= 1),
  multiplier           REAL    NOT NULL CHECK (multiplier > 0),
  max_hints            INTEGER NOT NULL CHECK (max_hints >= 0),
  seconds_per_question INTEGER NOT NULL CHECK (seconds_per_question > 0)
) STRICT;

CREATE TABLE questions (
  id             INTEGER PRIMARY KEY,
  category_id    INTEGER NOT NULL REFERENCES categories (id) ON DELETE RESTRICT,
  level_id       INTEGER NOT NULL REFERENCES levels (id) ON DELETE RESTRICT,
  type           TEXT    NOT NULL CHECK (type IN ('qcm', 'free')),
  text_fr        TEXT    NOT NULL,
  text_en        TEXT    NOT NULL,
  explanation_fr TEXT    NOT NULL DEFAULT '',
  explanation_en TEXT    NOT NULL DEFAULT '',
  enabled        INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  source         TEXT    NOT NULL DEFAULT 'admin' CHECK (source IN ('seed', 'import', 'admin')),
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
) STRICT;
CREATE INDEX questions_pick ON questions (category_id, level_id, enabled);

CREATE TABLE choices (
  id          INTEGER PRIMARY KEY,
  question_id INTEGER NOT NULL REFERENCES questions (id) ON DELETE CASCADE,
  position    INTEGER NOT NULL,
  text_fr     TEXT    NOT NULL,
  text_en     TEXT    NOT NULL,
  is_correct  INTEGER NOT NULL DEFAULT 0 CHECK (is_correct IN (0, 1)),
  UNIQUE (question_id, position)
) STRICT;

CREATE TABLE free_answers (
  question_id INTEGER PRIMARY KEY REFERENCES questions (id) ON DELETE CASCADE,
  answer      TEXT    NOT NULL CHECK (length(answer) >= 1)
) STRICT;

CREATE TABLE hints (
  id          INTEGER PRIMARY KEY,
  question_id INTEGER NOT NULL REFERENCES questions (id) ON DELETE CASCADE,
  position    INTEGER NOT NULL,
  text_fr     TEXT    NOT NULL,
  text_en     TEXT    NOT NULL,
  UNIQUE (question_id, position)
) STRICT;

CREATE TABLE games (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  mode       TEXT    NOT NULL CHECK (mode IN ('quiz', 'live')),
  settings   TEXT    NOT NULL DEFAULT '{}' CHECK (json_valid(settings)),
  started_at INTEGER NOT NULL,
  ended_at   INTEGER,
  score      INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX games_user ON games (user_id, started_at);

-- correctness : 0 = faux, 1 = juste, entre les deux = points partiels (QCM à plusieurs réponses).
CREATE TABLE game_answers (
  id          INTEGER PRIMARY KEY,
  game_id     INTEGER NOT NULL REFERENCES games (id) ON DELETE CASCADE,
  question_id INTEGER REFERENCES questions (id) ON DELETE SET NULL,
  given       TEXT    NOT NULL,
  correctness REAL    NOT NULL CHECK (correctness BETWEEN 0 AND 1),
  points      INTEGER NOT NULL,
  hints_used  INTEGER NOT NULL DEFAULT 0 CHECK (hints_used >= 0),
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  answered_at INTEGER NOT NULL
) STRICT;
CREATE INDEX game_answers_game ON game_answers (game_id);

CREATE TABLE user_stats (
  user_id        INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  points         INTEGER NOT NULL DEFAULT 0 CHECK (points >= 0),
  level          INTEGER NOT NULL DEFAULT 1 CHECK (level >= 1),
  current_streak INTEGER NOT NULL DEFAULT 0 CHECK (current_streak >= 0),
  best_streak    INTEGER NOT NULL DEFAULT 0 CHECK (best_streak >= 0)
) STRICT;
CREATE INDEX user_stats_rank ON user_stats (points DESC);

-- Un succès = une règle (rule_type, définie dans le code) + ses paramètres (données).
CREATE TABLE achievements (
  id             INTEGER PRIMARY KEY,
  slug           TEXT    NOT NULL UNIQUE CHECK (length(slug) BETWEEN 1 AND 40),
  name_fr        TEXT    NOT NULL,
  name_en        TEXT    NOT NULL,
  description_fr TEXT    NOT NULL,
  description_en TEXT    NOT NULL,
  rule_type      TEXT    NOT NULL,
  rule_params    TEXT    NOT NULL DEFAULT '{}' CHECK (json_valid(rule_params)),
  hidden         INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1)),
  enabled        INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1))
) STRICT;

CREATE TABLE user_achievements (
  user_id        INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  achievement_id INTEGER NOT NULL REFERENCES achievements (id) ON DELETE CASCADE,
  unlocked_at    INTEGER NOT NULL,
  PRIMARY KEY (user_id, achievement_id)
) STRICT;

-- Compteurs utilisés par les règles de succès (ex. "cmd:grep" = nombre d'utilisations).
CREATE TABLE user_counters (
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  key     TEXT    NOT NULL CHECK (length(key) BETWEEN 1 AND 80),
  value   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, key)
) STRICT;

CREATE TABLE settings (
  key        TEXT    PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 80),
  value      TEXT    NOT NULL CHECK (json_valid(value)),
  updated_at INTEGER NOT NULL
) STRICT;

-- Journal : pas de clé étrangère, pour garder les lignes après suppression d'un compte.
CREATE TABLE audit_log (
  id         INTEGER PRIMARY KEY,
  at         INTEGER NOT NULL,
  scope      TEXT    NOT NULL CHECK (scope IN ('web', 'admin', 'system')),
  actor_id   INTEGER,
  actor_name TEXT,
  ip         TEXT,
  action     TEXT    NOT NULL,
  detail     TEXT    NOT NULL DEFAULT ''
) STRICT;
CREATE INDEX audit_log_at ON audit_log (at);
