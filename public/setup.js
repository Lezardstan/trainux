// Réglages d'une partie : boutons « Tout sélectionner » et « Tout désélectionner » des catégories.
// Sans script, les boutons restent cachés et les cases se cochent une à une.
(() => {
  'use strict';
  for (const box of document.querySelectorAll('.select-all')) {
    const fieldset = box.closest('fieldset');
    if (fieldset === null) continue;
    box.hidden = false;
    for (const button of box.querySelectorAll('button[data-select]')) {
      button.addEventListener('click', () => {
        const value = button.dataset.select === 'all';
        for (const input of fieldset.querySelectorAll('input[type="checkbox"][name="category"]')) input.checked = value;
      });
    }
  }
})();
