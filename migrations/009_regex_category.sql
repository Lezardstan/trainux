-- Version 0.4.0 : nouvelle catégorie « Expressions régulières ».
-- Ses questions (data/questions/regex.yaml), ses explications (data/why/regex.yaml) et ses
-- exercices (data/exercices/lot3.yaml) sont chargés ensuite par trainux-admin.
-- Rien n'est fait si l'admin a déjà créé une catégorie avec ce slug.

INSERT OR IGNORE INTO categories (slug, name_fr, name_en, position) VALUES
  ('regex', 'Expressions régulières', 'Regular expressions',
   (SELECT coalesce(max(position), 0) + 1 FROM categories));
