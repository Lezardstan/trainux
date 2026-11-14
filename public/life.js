/* ============================================================
   life.js — simulation "particle life" en arriere-plan
   Une seule balise <script src="/static/life.js" defer></script>
   suffit. Le script cree lui-meme son canvas (z-index negatif,
   derriere le contenu) et son panneau de reglages discret.

   Adaptation pour Trainux : le script d'origine injectait ses
   regles CSS dans une balise <style>. La politique de securite
   du site (CSP) interdit les styles en ligne ; ces regles sont
   donc dans public/site.css (section "Fond anime"). Le reste du
   script est inchange.
   ============================================================ */
(function () {
    "use strict";

    var STORAGE_KEY = "lifeParticleSettings";

    // --- Valeurs par defaut (modifiables via les sliders) ------------
    var DEFAULTS = {
        rmax: 70,          // rayon d'interaction (px)
        force: 400,        // intensite globale des forces
        friction: 0.78,    // amortissement (0-1)
        density: 1          // multiplicateur du nombre de particules
    };

    var settings = loadSettings();

    // --- Palette accordee au theme rouge/or -------------------------
    var TYPES = [
        { color: "255,90,60" },   // orange braise
        { color: "255,205,90" },  // or
        { color: "220,30,30" },   // rouge vif
        { color: "255,255,255" }, // blanc / etincelle
        { color: "160,10,10" }    // rouge sombre
    ];
    var N_TYPES = TYPES.length;

    // Matrice d'attraction/repulsion entre types (fixe, entre -1 et 1)
    var MATRIX = [
        [ 0.6, -0.4,  0.3, -0.2,  0.1],
        [-0.3,  0.4, -0.5,  0.2, -0.1],
        [ 0.2, -0.6,  0.5,  0.3, -0.4],
        [-0.1,  0.5, -0.2,  0.2,  0.3],
        [ 0.3, -0.2,  0.4, -0.5,  0.5]
    ];

    var BETA = 0.3; // zone de repulsion pure (fraction de rmax)

    var reducedMotion = window.matchMedia &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    var canvas, ctx;
    var particles = [];
    var width = 0, height = 0, dpr = 1;
    var running = true;
    var lastT = null;

    function loadSettings() {
        try {
            var raw = localStorage.getItem(STORAGE_KEY);
            if (!raw) return Object.assign({}, DEFAULTS);
            var parsed = JSON.parse(raw);
            return Object.assign({}, DEFAULTS, parsed);
        } catch (e) {
            return Object.assign({}, DEFAULTS);
        }
    }

    function saveSettings() {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
        } catch (e) { /* stockage indisponible, on ignore */ }
    }

    function particleCount() {
        var area = window.innerWidth * window.innerHeight;
        var base = Math.round((area / 6500) * settings.density);
        var cap = window.innerWidth < 700 ? 160 : 420;
        return Math.max(30, Math.min(base, cap));
    }

    function resize() {
        dpr = window.devicePixelRatio || 1;
        width = window.innerWidth;
        height = window.innerHeight;
        canvas.width = Math.round(width * dpr);
        canvas.height = Math.round(height * dpr);
        canvas.style.width = width + "px";
        canvas.style.height = height + "px";
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function initParticles() {
        var n = particleCount();
        particles = [];
        for (var i = 0; i < n; i++) {
            particles.push({
                x: Math.random() * width,
                y: Math.random() * height,
                vx: 0,
                vy: 0,
                t: Math.floor(Math.random() * N_TYPES)
            });
        }
    }

    function forceFn(r, a) {
        if (r < BETA) {
            return r / BETA - 1;
        } else if (r < 1) {
            return a * (1 - Math.abs(2 * r - 1 - BETA) / (1 - BETA));
        }
        return 0;
    }

    function step(dt) {
        var n = particles.length;
        var rmax = settings.rmax;
        var forceScale = settings.force;

        for (var i = 0; i < n; i++) {
            var p = particles[i];
            var fx = 0, fy = 0;

            for (var j = 0; j < n; j++) {
                if (i === j) continue;
                var q = particles[j];

                var dx = q.x - p.x;
                var dy = q.y - p.y;

                if (dx > width / 2) dx -= width;
                else if (dx < -width / 2) dx += width;
                if (dy > height / 2) dy -= height;
                else if (dy < -height / 2) dy += height;

                var d2 = dx * dx + dy * dy;
                if (d2 < 0.0001 || d2 > rmax * rmax) continue;

                var d = Math.sqrt(d2);
                var a = MATRIX[p.t][q.t];
                var f = forceFn(d / rmax, a);

                fx += (dx / d) * f;
                fy += (dy / d) * f;
            }

            p.vx += fx * forceScale * dt;
            p.vy += fy * forceScale * dt;

            var damp = Math.pow(1 - settings.friction, dt);
            p.vx *= damp;
            p.vy *= damp;

            p.x += p.vx * dt;
            p.y += p.vy * dt;

            if (p.x < 0) p.x += width;
            else if (p.x >= width) p.x -= width;
            if (p.y < 0) p.y += height;
            else if (p.y >= height) p.y -= height;
        }
    }

    function draw() {
        ctx.clearRect(0, 0, width, height);
        for (var i = 0; i < particles.length; i++) {
            var p = particles[i];
            var col = TYPES[p.t].color;

            ctx.beginPath();
            ctx.fillStyle = "rgba(" + col + ",0.9)";
            ctx.shadowColor = "rgba(" + col + ",0.8)";
            ctx.shadowBlur = 6;
            ctx.arc(p.x, p.y, 2.2, 0, Math.PI * 2);
            ctx.fill();
        }
        ctx.shadowBlur = 0;
    }

    function loop(t) {
        if (!running) return;
        if (lastT === null) lastT = t;
        var dt = Math.min((t - lastT) / 1000, 0.05);
        lastT = t;

        if (!reducedMotion) step(dt);
        draw();

        requestAnimationFrame(loop);
    }

    // --- Creation du canvas (si absent) -------------------------------
    function ensureCanvas() {
        canvas = document.getElementById("life-canvas");
        if (!canvas) {
            canvas = document.createElement("canvas");
            canvas.id = "life-canvas";
            document.body.appendChild(canvas);
        }
        // Adaptation Trainux : placement du canvas pose directement par le script
        // (autorise par la politique de securite), pour qu'il reste en fond de page
        // meme si la feuille de style n'est pas encore chargee ou est perimee.
        canvas.style.position = "fixed";
        canvas.style.top = "0";
        canvas.style.left = "0";
        canvas.style.zIndex = "-1";
        canvas.style.pointerEvents = "none";
        canvas.style.display = "block";
        ctx = canvas.getContext("2d", { alpha: true });
    }

    // --- Panneau de reglages ------------------------------------------
    var SLIDER_DEFS = [
        { key: "rmax",     label: "Portee",    min: 30,  max: 150, step: 1,    reinit: false },
        { key: "force",    label: "Intensite", min: 50,  max: 800, step: 10,   reinit: false },
        { key: "friction", label: "Viscosite", min: 0.4, max: 0.95, step: 0.01, reinit: false },
        { key: "density",  label: "Densite",   min: 0.3, max: 2,   step: 0.1,  reinit: true }
    ];

    function buildPanel() {
        var toggle = document.createElement("div");
        toggle.id = "life-toggle";
        toggle.title = "Reglages de l'animation";
        toggle.textContent = "\u2699"; // engrenage

        var panel = document.createElement("div");
        panel.id = "life-panel";

        SLIDER_DEFS.forEach(function (def) {
            var label = document.createElement("label");

            var row = document.createElement("div");
            row.className = "row";
            var name = document.createElement("span");
            name.textContent = def.label;
            var val = document.createElement("span");
            val.className = "val";
            val.textContent = settings[def.key];
            row.appendChild(name);
            row.appendChild(val);

            var input = document.createElement("input");
            input.type = "range";
            input.min = def.min;
            input.max = def.max;
            input.step = def.step;
            input.value = settings[def.key];

            input.addEventListener("input", function () {
                var v = parseFloat(input.value);
                settings[def.key] = v;
                val.textContent = def.step < 1 ? v.toFixed(2) : v;
                saveSettings();
                if (def.reinit) initParticles();
            });

            label.appendChild(row);
            label.appendChild(input);
            panel.appendChild(label);
        });

        var reset = document.createElement("button");
        reset.className = "reset";
        reset.type = "button";
        reset.textContent = "Reinitialiser";
        reset.addEventListener("click", function () {
            settings = Object.assign({}, DEFAULTS);
            saveSettings();
            panel.querySelectorAll("input[type=range]").forEach(function (input, idx) {
                var def = SLIDER_DEFS[idx];
                input.value = settings[def.key];
                input.dispatchEvent(new Event("input"));
            });
        });
        panel.appendChild(reset);

        toggle.addEventListener("click", function () {
            panel.classList.toggle("open");
        });

        document.body.appendChild(panel);
        document.body.appendChild(toggle);
    }

    function init() {
        ensureCanvas();
        buildPanel();

        resize();
        initParticles();

        window.addEventListener("resize", resize);
        document.addEventListener("visibilitychange", function () {
            running = !document.hidden;
            if (running) {
                lastT = null;
                requestAnimationFrame(loop);
            }
        });

        requestAnimationFrame(loop);
    }

    if (document.body) {
        init();
    } else {
        document.addEventListener("DOMContentLoaded", init);
    }
})();
