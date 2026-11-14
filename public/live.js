// Test live : envoie chaque ligne de commande au serveur et affiche la réponse, sans
// recharger la page. Aucune commande n'est exécutée dans le navigateur : ce script ne fait
// qu'afficher du texte (jamais interprété comme du HTML).
'use strict';

(() => {
  const form = document.getElementById('term-form');
  const screen = document.getElementById('screen');
  const input = document.getElementById('line');
  const prompt = document.getElementById('prompt');
  const term = document.getElementById('term');
  if (!form || !screen || !input || !prompt || !term) return;

  const text = term.dataset;
  const csrf = form.elements.namedItem('_csrf').value;
  const SCREEN_MAX = 64 * 1024;
  const history = [];
  let position = 0;
  let busy = false;

  const scroll = () => {
    screen.scrollTop = screen.scrollHeight;
  };

  const append = (value) => {
    if (value === '') return;
    screen.append(document.createTextNode(value));
    // L'écran ne garde que la fin, comme le serveur.
    if (screen.textContent.length > SCREEN_MAX) {
      const kept = screen.textContent.slice(-SCREEN_MAX / 2);
      screen.textContent = kept.slice(kept.indexOf('\n') + 1);
    }
    scroll();
  };

  const showChecks = (list) => {
    list.forEach((ok, index) => {
      const item = document.querySelector(`#checks li[data-index="${index}"]`);
      if (!item) return;
      item.classList.toggle('ok', ok);
      const mark = item.querySelector('.mark');
      if (mark) mark.textContent = ok ? '✓' : '○';
      const state = item.querySelector('.visually-hidden');
      if (state) state.textContent = ` : ${ok ? text.ok : text.todo}`;
    });
  };

  const solved = (points) => {
    form.hidden = true;
    const box = document.getElementById('solved');
    const label = document.getElementById('solved-points');
    if (label) label.textContent = text.points.replace('{points}', String(points));
    if (box) box.hidden = false;
    const next = document.getElementById('solved-next');
    if (next) next.focus();
  };

  scroll();
  // Un clic dans le terminal donne la main au champ, sauf pendant une sélection de texte.
  term.addEventListener('click', () => {
    if (!form.hidden && String(window.getSelection()) === '') input.focus();
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    const line = input.value;
    input.value = '';
    if (line.trim() !== '' && history[history.length - 1] !== line) history.push(line);
    if (history.length > 200) history.shift();
    position = history.length;

    try {
      const response = await fetch(form.action, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
          'X-CSRF-Token': csrf,
        },
        body: new URLSearchParams({ line }),
      });
      const data = await response.json();
      if (!data.ok) {
        if (data.reload) {
          window.location.assign('/live/play');
          return;
        }
        append(`${prompt.textContent}${line}\n${data.error}\n`);
        return;
      }
      if (data.reset) append(`${text.reset}\n`);
      if (data.clear) screen.textContent = '';
      else append(data.echo);
      if (data.exit) append(`${text.exit}\n`);
      for (const name of data.unlocked) append(`${text.unlocked.replace('{name}', name)}\n`);
      prompt.textContent = data.prompt;
      showChecks(data.checks);
      const score = document.getElementById('score');
      if (score) score.textContent = text.score.replace('{score}', String(data.score));
      if (data.solved) solved(data.points);
    } catch {
      append(`${text.network}\n`);
    } finally {
      busy = false;
      if (!form.hidden) input.focus();
    }
  });

  // Flèches haut et bas : commandes précédentes. Ctrl+L : efface l'écran (comme clear).
  input.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowUp') {
      if (position > 0) position -= 1;
      input.value = history[position] ?? '';
      event.preventDefault();
    } else if (event.key === 'ArrowDown') {
      position = Math.min(history.length, position + 1);
      input.value = history[position] ?? '';
      event.preventDefault();
    } else if (event.key === 'l' && event.ctrlKey) {
      screen.textContent = '';
      event.preventDefault();
    }
  });
})();
