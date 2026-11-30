// Maxwell : ferme la bulle, le fait taire ou referme la présentation sans recharger la page.
// Les formulaires marchent aussi sans ce script. Aucun texte n'est inséré comme du HTML.
'use strict';

(() => {
  /** Envoie un formulaire en arrière-plan ; vrai si le serveur l'a accepté. */
  const send = async (form) => {
    const csrf = form.elements.namedItem('_csrf');
    const body = new URLSearchParams();
    for (const element of form.elements) {
      if (element.name && element.name !== '_csrf' && typeof element.value === 'string') body.append(element.name, element.value);
    }
    try {
      const response = await fetch(form.action, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'X-CSRF-Token': csrf ? csrf.value : '' },
        body,
      });
      return response.ok;
    } catch {
      return false;
    }
  };

  const intercept = (id, after) => {
    const form = document.getElementById(id);
    if (!form) return;
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (await send(form)) after(form);
      else form.submit();
    });
  };

  const bubble = document.getElementById('maxwell-bubble');
  intercept('maxwell-close', () => {
    if (bubble) bubble.hidden = true;
  });
  intercept('maxwell-mute', (form) => {
    if (bubble) bubble.hidden = true;
    form.remove();
  });
  intercept('maxwell-intro-form', () => {
    const intro = document.getElementById('maxwell-intro');
    if (intro) intro.remove();
  });
})();
