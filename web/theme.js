// Běží v hlavičce před vykreslením, aby stránka neproblikla. Server vložené skripty blokuje, proto je to soubor.
(function () {
  try {
    var theme = localStorage.getItem("orca-note:theme") || "system";
    var dark = theme === "dark" || (theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
    document.documentElement.classList.toggle("dark", dark);
  } catch (e) {}
})();
