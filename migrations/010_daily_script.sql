-- Version 0.5.0 : défi du jour (/daily-script).
-- Un défi est un exercice de script bash : le joueur écrit un script, le serveur l'exécute
-- dans un système simulé neuf, puis contrôle l'état obtenu. setup, checks et hints sont du
-- JSON décrivant des données ; starter et solution sont des textes de script, exécutés
-- seulement par le simulateur (jamais par la machine).

CREATE TABLE daily_challenges (
  id           INTEGER PRIMARY KEY,
  slug         TEXT    NOT NULL UNIQUE CHECK (length(slug) BETWEEN 1 AND 40),
  -- Palier de difficulté : un des niveaux du jeu.
  level_id     INTEGER NOT NULL REFERENCES levels (id) ON DELETE RESTRICT,
  title_fr     TEXT    NOT NULL,
  title_en     TEXT    NOT NULL,
  statement_fr TEXT    NOT NULL,
  statement_en TEXT    NOT NULL,
  setup        TEXT    NOT NULL CHECK (json_valid(setup)),
  checks       TEXT    NOT NULL CHECK (json_valid(checks)),
  -- Arguments donnés au script lors de la validation ($1, $2…).
  args         TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(args)),
  hints        TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(hints)),
  -- Début de script affiché dans l'éditeur.
  starter      TEXT    NOT NULL DEFAULT '',
  -- Script de référence : sert au contrôle à l'enregistrement, jamais montré au joueur.
  solution     TEXT    NOT NULL,
  enabled      INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  source       TEXT    NOT NULL DEFAULT 'admin' CHECK (source IN ('seed', 'import', 'admin')),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
) STRICT;
CREATE INDEX daily_challenges_pick ON daily_challenges (level_id, enabled);

-- Programme : défi imposé pour un jour et un palier. Sans ligne ici, le défi du jour est
-- tiré à tour de rôle parmi les défis actifs du palier (le même pour tous les joueurs).
CREATE TABLE daily_schedule (
  day          TEXT    NOT NULL CHECK (day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  level_id     INTEGER NOT NULL REFERENCES levels (id) ON DELETE CASCADE,
  challenge_id INTEGER NOT NULL REFERENCES daily_challenges (id) ON DELETE CASCADE,
  PRIMARY KEY (day, level_id)
) STRICT;

-- Défis réussis par les comptes : un par jour au plus. Les invités ne sont pas enregistrés.
CREATE TABLE daily_results (
  user_id      INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  day          TEXT    NOT NULL CHECK (day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  level_id     INTEGER REFERENCES levels (id) ON DELETE SET NULL,
  challenge_id INTEGER REFERENCES daily_challenges (id) ON DELETE SET NULL,
  attempts     INTEGER NOT NULL CHECK (attempts >= 1),
  points       INTEGER NOT NULL CHECK (points >= 0),
  solved_at    INTEGER NOT NULL,
  PRIMARY KEY (user_id, day)
) STRICT;

-- Progression d'un compte : palier atteint et série de jours consécutifs.
CREATE TABLE daily_progress (
  user_id        INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  -- Rang du palier (levels.rank) proposé au joueur ; il monte à chaque défi réussi.
  tier_rank      INTEGER NOT NULL DEFAULT 1 CHECK (tier_rank >= 1),
  current_streak INTEGER NOT NULL DEFAULT 0 CHECK (current_streak >= 0),
  best_streak    INTEGER NOT NULL DEFAULT 0 CHECK (best_streak >= 0),
  last_day       TEXT
) STRICT;

-- Succès de série du défi du jour. Modifiables ensuite dans la console admin.
INSERT INTO achievements (slug, name_fr, name_en, description_fr, description_en, rule_type, rule_params, hidden) VALUES
  ('defi-5-jours',   'Bonne habitude',  'Good habit',     'Réussir le défi du jour 5 jours de suite.',   'Solve the daily challenge 5 days in a row.',   'daily_streak', '{"days":5}', 0),
  ('defi-10-jours',  'Régulier',        'Steady',         'Réussir le défi du jour 10 jours de suite.',  'Solve the daily challenge 10 days in a row.',  'daily_streak', '{"days":10}', 0),
  ('defi-30-jours',  'Un mois de bash', 'A month of bash', 'Réussir le défi du jour 30 jours de suite.', 'Solve the daily challenge 30 days in a row.',  'daily_streak', '{"days":30}', 0),
  ('defi-100-jours', 'Centurion',       'Centurion',      'Réussir le défi du jour 100 jours de suite.', 'Solve the daily challenge 100 days in a row.', 'daily_streak', '{"days":100}', 0),
  ('defi-365-jours', 'Une année de shell', 'A year of shell', 'Réussir le défi du jour 365 jours de suite.', 'Solve the daily challenge 365 days in a row.', 'daily_streak', '{"days":365}', 0)
ON CONFLICT (slug) DO NOTHING;
