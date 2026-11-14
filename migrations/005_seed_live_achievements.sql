-- Succès de départ du Test live (terminal simulé). Ce sont des données : modifiables
-- ensuite dans la console admin. Les succès cachés s'affichent « ??? » tant qu'ils ne sont pas débloqués.
-- ON CONFLICT : si l'admin a déjà créé un succès du même identifiant, il est gardé tel quel.

INSERT INTO achievements (slug, name_fr, name_en, description_fr, description_en, rule_type, rule_params, hidden) VALUES
  ('premiere-commande', 'Première commande',  'First command',      'Taper une première commande dans le terminal.',                'Type a first command in the terminal.',                    'commands_run', '{"count":1}', 0),
  ('cent-commandes',    'Doigts agiles',      'Nimble fingers',     'Taper 100 lignes de commande.',                                'Type 100 command lines.',                                  'commands_run', '{"count":100}', 0),
  ('mille-commandes',   'Vit dans le shell',  'Lives in the shell', 'Taper 1000 lignes de commande.',                               'Type 1000 command lines.',                                 'commands_run', '{"count":1000}', 0),
  ('longue-ligne',      'Phrase complète',    'Full sentence',      'Réussir une ligne de commande d''au moins 60 caractères.',     'Succeed with a command line of at least 60 characters.',   'command_length', '{"min_chars":60}', 0),
  ('tres-longue-ligne', 'Romancier',          'Novelist',           'Réussir une ligne de commande d''au moins 120 caractères.',    'Succeed with a command line of at least 120 characters.',  'command_length', '{"min_chars":120}', 0),
  ('plombier',          'Plombier',           'Plumber',            'Réussir une ligne avec au moins 3 tubes (|).',                 'Succeed with a line using at least 3 pipes (|).',          'pipe_count', '{"min_pipes":3}', 0),
  ('tuyauterie',        'Tuyauterie',         'Pipework',           'Réussir une ligne avec au moins 6 tubes (|).',                 'Succeed with a line using at least 6 pipes (|).',          'pipe_count', '{"min_pipes":6}', 0),
  ('boite-a-outils',    'Boîte à outils',     'Toolbox',            'Utiliser 20 commandes différentes.',                           'Use 20 different commands.',                               'distinct_commands', '{"count":20}', 0),
  ('couteau-suisse',    'Couteau suisse',     'Swiss army knife',   'Utiliser 45 commandes différentes.',                           'Use 45 different commands.',                               'distinct_commands', '{"count":45}', 0),
  ('premier-exercice',  'Mise en pratique',   'Hands on',           'Réussir un premier exercice du Test live.',                    'Solve a first live test exercise.',                        'exercises_solved', '{"count":1}', 0),
  ('administrateur',    'Administrateur',     'Administrator',      'Réussir 25 exercices du Test live.',                           'Solve 25 live test exercises.',                            'exercises_solved', '{"count":25}', 0),
  ('apprenti-sorcier',  'Apprenti sorcier',   'Sorcerer''s apprentice', 'Tenter un geste dangereux (rm -rf /, kill 1, reboot…).',   'Attempt a dangerous move (rm -rf /, kill 1, reboot…).',    'danger_attempts', '{"count":1}', 1),
  ('casse-cou',         'Casse-cou',          'Daredevil',          'Tenter 5 gestes dangereux.',                                   'Attempt 5 dangerous moves.',                               'danger_attempts', '{"count":5}', 1),
  ('hors-piste',        'Hors-piste',         'Off-piste',          'Demander un outil que le simulateur ne propose pas.',          'Ask for a tool the simulator does not provide.',           'unavailable_commands', '{"count":1}', 1)
ON CONFLICT (slug) DO NOTHING;
