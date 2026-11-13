-- Succès de départ. Ce sont des données : modifiables ensuite dans la console admin.
-- rule_type désigne une règle du code (src/core/achievements/rules), rule_params ses paramètres.

INSERT INTO achievements (slug, name_fr, name_en, description_fr, description_en, rule_type, rule_params, hidden) VALUES
  ('premier-pas',   'Premier pas',        'First step',       'Donner une première bonne réponse.',                        'Give a first correct answer.',                         'correct_answers', '{"count":1}', 0),
  ('centurion',     'Centurion',          'Centurion',        'Donner 100 bonnes réponses.',                               'Give 100 correct answers.',                            'correct_answers', '{"count":100}', 0),
  ('serie-5',       'Sur la lancée',      'On a roll',        '5 bonnes réponses de suite dans une partie.',               '5 correct answers in a row in one game.',              'streak', '{"min":5}', 0),
  ('serie-10',      'Inarrêtable',        'Unstoppable',      '10 bonnes réponses de suite dans une partie.',              '10 correct answers in a row in one game.',             'streak', '{"min":10}', 0),
  ('serie-25',      'Machine',            'Machine',          '25 bonnes réponses de suite dans une partie.',              '25 correct answers in a row in one game.',             'streak', '{"min":25}', 0),
  ('sans-faute',    'Sans faute',         'Flawless',         'Terminer une partie d''au moins 10 questions sans erreur.', 'Finish a game of at least 10 questions with no mistake.', 'perfect_game', '{"min_questions":10}', 0),
  ('points-100',    'Cent points',        'One hundred',      'Atteindre 100 points.',                                     'Reach 100 points.',                                    'points_total', '{"min":100}', 0),
  ('points-1000',   'Mille points',       'One thousand',     'Atteindre 1000 points.',                                    'Reach 1000 points.',                                   'points_total', '{"min":1000}', 0),
  ('points-5000',   'Cinq mille points',  'Five thousand',    'Atteindre 5000 points.',                                    'Reach 5000 points.',                                   'points_total', '{"min":5000}', 0),
  ('niveau-5',      'Niveau 5',           'Level 5',          'Atteindre le niveau 5.',                                    'Reach level 5.',                                       'level_reached', '{"level":5}', 0),
  ('niveau-10',     'Niveau 10',          'Level 10',         'Atteindre le niveau 10.',                                   'Reach level 10.',                                      'level_reached', '{"level":10}', 0),
  ('sans-filet',    'Sans filet',         'No safety net',    'Donner 25 bonnes réponses sans indice.',                    'Give 25 correct answers without a hint.',              'no_hint_answers', '{"count":25}', 0),
  ('touche-a-tout', 'Touche-à-tout',      'Jack of all trades', 'Une bonne réponse dans chaque catégorie.',                'One correct answer in every category.',                'all_categories', '{}', 0),
  ('eclair',        'Éclair',             'Lightning',        'Donner une bonne réponse en moins de 5 secondes.',          'Give a correct answer in under 5 seconds.',            'fast_answer', '{"max_seconds":5}', 1),
  ('habitue',       'Habitué',            'Regular',          'Jouer 10 parties.',                                         'Play 10 games.',                                       'games_played', '{"count":10}', 0),
  ('assidu-3',      'Assidu',             'Diligent',         'Jouer 3 jours de suite.',                                   'Play 3 days in a row.',                                'days_in_a_row', '{"days":3}', 0),
  ('assidu-7',      'Une semaine',        'A full week',      'Jouer 7 jours de suite.',                                   'Play 7 days in a row.',                                'days_in_a_row', '{"days":7}', 0);
