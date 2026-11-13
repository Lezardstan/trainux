import type { Rule } from '../types.js';

export const allCategories: Rule = {
  name: 'all_categories',
  label: 'Au moins une bonne réponse dans chaque catégorie qui a des questions',
  events: ['answer'],
  params: {},
  check: ({ db, counter }) => {
    const categories = db
      .prepare('SELECT DISTINCT category_id AS id FROM questions WHERE enabled = 1')
      .all() as Array<{ id: number }>;
    return categories.length > 0 && categories.every((category) => counter(`cat:${category.id}`) > 0);
  },
};
