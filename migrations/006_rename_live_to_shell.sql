-- Le mode « Test live » s'appelle désormais « Shell ». Les descriptions des succès de départ
-- qui le nomment sont mises à jour, seulement si l'admin ne les a pas modifiées.

UPDATE achievements SET description_fr = 'Réussir un premier exercice du Shell.'
  WHERE slug = 'premier-exercice' AND description_fr = 'Réussir un premier exercice du Test live.';
UPDATE achievements SET description_en = 'Solve a first Shell exercise.'
  WHERE slug = 'premier-exercice' AND description_en = 'Solve a first live test exercise.';
UPDATE achievements SET description_fr = 'Réussir 25 exercices du Shell.'
  WHERE slug = 'administrateur' AND description_fr = 'Réussir 25 exercices du Test live.';
UPDATE achievements SET description_en = 'Solve 25 Shell exercises.'
  WHERE slug = 'administrateur' AND description_en = 'Solve 25 live test exercises.';
