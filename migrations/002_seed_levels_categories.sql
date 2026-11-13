-- Niveaux et catégories de départ. Ce sont des données : modifiables ensuite par la console
-- admin ou par import, sans toucher au code.

INSERT INTO levels (slug, name_fr, name_en, rank, multiplier, max_hints, seconds_per_question) VALUES
  ('bac',    'BAC',                     'High school',          1, 1.0, 3, 60),
  ('bac+2',  'BAC+2',                   'Associate degree',     2, 1.5, 2, 45),
  ('bac+3',  'BAC+3',                   'Bachelor''s degree',   3, 2.0, 2, 45),
  ('pro',    'Professionnel confirmé',  'Senior professional',  4, 3.0, 1, 30),
  ('expert', 'Expert',                  'Expert',               5, 4.0, 0, 20);

INSERT INTO categories (slug, name_fr, name_en, position) VALUES
  ('fichiers',   'Fichiers et navigation',  'Files and navigation',   1),
  ('droits',     'Droits et utilisateurs',  'Permissions and users',  2),
  ('processus',  'Processus et services',   'Processes and services', 3),
  ('reseau',     'Réseau',                  'Networking',             4),
  ('stockage',   'Paquets et stockage',     'Packages and storage',   5),
  ('texte',      'Texte et shell',          'Text and shell',         6),
  ('securite',   'Sécurité',                'Security',               7);
