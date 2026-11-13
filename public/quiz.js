// Compte à rebours du quizz. Le temps est contrôlé par le serveur : ce script ne fait
// qu'afficher les secondes restantes et envoyer le formulaire quand elles sont écoulées.
(function () {
  'use strict';
  var timer = document.getElementById('timer');
  var form = document.getElementById('answer-form');
  if (!timer || !form) return;
  var remaining = Number(timer.getAttribute('data-remaining'));
  if (!isFinite(remaining)) return;
  var end = Date.now() + remaining * 1000;
  function tick() {
    var left = Math.max(0, Math.ceil((end - Date.now()) / 1000));
    timer.textContent = String(left);
    if (left <= 0) {
      form.submit();
      return;
    }
    setTimeout(tick, 250);
  }
  tick();
})();
