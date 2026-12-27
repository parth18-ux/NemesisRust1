// Applies the saved or system colour theme before the first paint (a classic script, so it runs in <head>).
// The key is shared with web/src/lib/theme.ts; "rt-ui-theme" is the landing page's old one, where only "light" was a choice.
(function () {
  var t = null;
  try { t = localStorage.getItem("rt-theme") || (localStorage.getItem("rt-ui-theme") === "light" ? "light" : null); } catch (e) { /* storage blocked: follow the system */ }
  if (!t) t = window.matchMedia && matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  document.documentElement.setAttribute("data-theme", t);
})();
