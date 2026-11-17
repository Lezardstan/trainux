-- Version 0.2.0.
-- 1. Chaque niveau reçoit une couleur (bouton de la page de réglages) et un seuil de points
--    à partir duquel un compte peut le choisir. Les deux se règlent dans la console.
-- 2. Les cinq niveaux de départ prennent des noms de commandes, seulement si l'admin ne les a
--    pas renommés.
-- 3. Photos de profil : une par compte, déjà réduite et réencodée par le serveur.

ALTER TABLE levels ADD COLUMN color TEXT NOT NULL DEFAULT '#8C0000'
  CHECK (length(color) = 7 AND color GLOB '#[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]');
ALTER TABLE levels ADD COLUMN unlock_points INTEGER NOT NULL DEFAULT 0
  CHECK (unlock_points BETWEEN 0 AND 1000000000);

UPDATE levels SET color = '#FEB8B8', unlock_points = 0    WHERE slug = 'bac';
UPDATE levels SET color = '#FE8B8B', unlock_points = 200  WHERE slug = 'bac+2';
UPDATE levels SET color = '#FD5D5D', unlock_points = 500  WHERE slug = 'bac+3';
UPDATE levels SET color = '#FC0303', unlock_points = 800  WHERE slug = 'pro';
UPDATE levels SET color = '#740101', unlock_points = 1000 WHERE slug = 'expert';

UPDATE levels SET name_fr = 'cat premiers_pas.txt', name_en = 'cat premiers_pas.txt'
  WHERE slug = 'bac' AND name_fr = 'BAC' AND name_en = 'High school';
UPDATE levels SET name_fr = 'echo "noob"', name_en = 'echo "noob"'
  WHERE slug = 'bac+2' AND name_fr = 'BAC+2' AND name_en = 'Associate degree';
UPDATE levels SET name_fr = 'cd progress', name_en = 'cd progress'
  WHERE slug = 'bac+3' AND name_fr = 'BAC+3' AND name_en = 'Bachelor''s degree';
UPDATE levels SET name_fr = 'getenforce', name_en = 'getenforce'
  WHERE slug = 'pro' AND name_fr = 'Professionnel confirmé' AND name_en = 'Senior professional';
UPDATE levels SET name_fr = 'kill -9 game', name_en = 'kill -9 game'
  WHERE slug = 'expert' AND name_fr = 'Expert' AND name_en = 'Expert';

CREATE TABLE user_avatars (
  user_id    INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  image      BLOB    NOT NULL CHECK (length(image) BETWEEN 1 AND 262144),
  updated_at INTEGER NOT NULL
) STRICT;
