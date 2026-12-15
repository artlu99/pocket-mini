// Motion (motion.dev), the vanilla build. The pages are hono/jsx, not React.
(function () {
  if (!window.Motion) return;
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  var animate = Motion.animate;
  var stagger = Motion.stagger;
  var ease = [0.22, 1, 0.36, 1];

  var enter = document.querySelectorAll("main > *, .dock");
  if (enter.length) {
    animate(enter, { opacity: [0, 1], y: [12, 0] }, { duration: 0.5, ease: ease, delay: stagger(0.05) });
  }

  var photo = document.querySelector(".scene-photo");
  if (photo) animate(photo, { scale: [1, 1.06] }, { duration: 28, ease: "linear" });

  var pressed = null;
  function release() {
    if (!pressed) return;
    animate(pressed, { scale: 1 }, { type: "spring", stiffness: 500, damping: 34 });
    pressed = null;
  }
  document.addEventListener("pointerdown", function (e) {
    var el = e.target.closest && e.target.closest("a.card, .btn");
    if (!el || el.disabled) return;
    pressed = el;
    animate(el, { scale: 0.97 }, { type: "spring", stiffness: 640, damping: 30 });
  });
  document.addEventListener("pointerup", release);
  document.addEventListener("pointercancel", release);

  // The box list refreshes on a timer. Leave that still. Animate a new job or SSH panel.
  document.body.addEventListener("htmx:afterSwap", function (e) {
    var t = e.detail && e.detail.target;
    if (!t || t.id === "boxes" || t.id === "recent") return;
    if (t.id === "job" || t.id === "action" || (t.closest && t.closest("#action"))) {
      animate(t, { opacity: [0, 1], y: [8, 0] }, { duration: 0.35, ease: ease });
    }
  });
})();
