// Défi du jour : envoie le script (exécution ou validation) et les lignes du terminal de test,
// et affiche les réponses sans recharger la page. Aucune commande n'est exécutée dans le
// navigateur : ce script ne fait qu'afficher du texte (jamais interprété comme du HTML).
// Sans JavaScript, les formulaires fonctionnent aussi (la page est rechargée).
'use strict';

(() => {
  const scriptForm = document.getElementById('script-form');
  const editor = document.getElementById('script');
  const termForm = document.getElementById('term-form');
  const screen = document.getElementById('screen');
  const input = document.getElementById('line');
  const prompt = document.getElementById('prompt');
  const term = document.getElementById('term');
  if (!scriptForm || !editor || !termForm || !screen || !input || !prompt || !term) return;

  const text = term.dataset;
  const csrf = termForm.elements.namedItem('_csrf').value;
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
    if (screen.textContent.length > SCREEN_MAX) {
      const kept = screen.textContent.slice(-SCREEN_MAX / 2);
      screen.textContent = kept.slice(kept.indexOf('\n') + 1);
    }
    scroll();
  };

  const post = async (url, fields) => {
    const response = await fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'X-CSRF-Token': csrf },
      body: new URLSearchParams(fields),
    });
    return response.json();
  };

  /** Réponse du terminal (ligne tapée ou script exécuté). */
  const showTerminal = (data, fallback) => {
    if (!data.ok) {
      if (data.reload) {
        window.location.assign('/daily-script');
        return;
      }
      append(`${fallback}${data.error}\n`);
      return;
    }
    if (data.reset) append(`${text.reset}\n`);
    if (data.clear) screen.textContent = '';
    else append(data.echo);
    if (data.exit) append(`${text.exit}\n`);
    prompt.textContent = data.prompt;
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

  const showResult = (data) => {
    const box = document.getElementById('result');
    const title = box ? box.querySelector('h3') : null;
    const status = document.getElementById('result-status');
    const output = document.getElementById('result-output');
    if (title) title.textContent = text.result.replace('{n}', String(data.attempts));
    if (status) {
      status.textContent = text.status.replace('{status}', String(data.status));
      status.classList.toggle('bad', data.status !== 0);
    }
    if (output) output.textContent = data.output;
    if (box) box.hidden = false;
  };

  const solved = (data) => {
    const split = document.querySelector('.daily-split');
    const box = document.getElementById('solved');
    const detail = document.getElementById('solved-detail');
    if (detail && data.points > 0) detail.textContent = `${text.points.replace('{points}', String(data.points))} · ${text.streak.replace('{n}', String(data.streak))}`;
    const list = document.getElementById('solved-unlocked');
    if (list) {
      for (const name of data.unlocked) {
        const item = document.createElement('li');
        const strong = document.createElement('strong');
        strong.textContent = name;
        item.append(document.createTextNode(`${text.unlocked} `), strong);
        list.append(item);
      }
    }
    if (box) {
      box.hidden = false;
      box.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    // Le défi est réussi : plus rien à envoyer. Le script reste visible, en lecture seule.
    editor.readOnly = true;
    for (const button of scriptForm.querySelectorAll('button')) button.disabled = true;
    termForm.hidden = true;
    if (split) split.classList.add('done');
  };

  // --- Éditeur : Tab insère deux espaces (Échap puis Tab pour sortir du champ) ---
  let escaped = false;
  editor.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      escaped = true;
      return;
    }
    if (event.key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.altKey && !escaped && !editor.readOnly) {
      event.preventDefault();
      const start = editor.selectionStart;
      const end = editor.selectionEnd;
      editor.setRangeText('  ', start, end, 'end');
    }
    escaped = false;
  });

  // --- Boutons du script : exécuter, valider (réinitialiser recharge la page) ---
  scriptForm.addEventListener('submit', async (event) => {
    const button = event.submitter;
    const action = button ? button.getAttribute('formaction') || scriptForm.action : scriptForm.action;
    if (action.endsWith('/reset')) return; // envoi normal : la page est rechargée
    event.preventDefault();
    if (busy) return;
    busy = true;
    try {
      const data = await post(action, { script: editor.value });
      if (action.endsWith('/try')) {
        showTerminal(data, '');
        return;
      }
      if (!data.ok) {
        if (data.reload) {
          window.location.assign('/daily-script');
          return;
        }
        append(`${data.error}\n`);
        return;
      }
      showChecks(data.passed);
      showResult(data);
      if (data.solved) solved(data);
    } catch {
      append(`${text.network}\n`);
    } finally {
      busy = false;
    }
  });

  // --- Terminal de test ---
  scroll();
  term.addEventListener('click', (event) => {
    if (event.target instanceof Element && event.target.closest('button, a')) return;
    if (!termForm.hidden && String(window.getSelection()) === '') input.focus();
  });

  termForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    const line = input.value;
    input.value = '';
    if (line.trim() !== '' && history[history.length - 1] !== line) history.push(line);
    if (history.length > 200) history.shift();
    position = history.length;
    try {
      showTerminal(await post(termForm.action, { line }), `${prompt.textContent}${line}\n`);
    } catch {
      append(`${text.network}\n`);
    } finally {
      busy = false;
      if (!termForm.hidden) input.focus();
    }
  });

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
