const theme = document.querySelector(".theme-toggle");
const themes = ["system", "light", "dark"];
let savedTheme;
try { savedTheme = localStorage.getItem("team-connect-theme"); } catch {}
let currentTheme = themes.includes(savedTheme) ? savedTheme : "system";

function applyTheme() {
  if (currentTheme === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = currentTheme;
  if (!theme) return;
  const next = themes[(themes.indexOf(currentTheme) + 1) % themes.length];
  theme.setAttribute("aria-label", `Theme: ${currentTheme}. Switch to ${next} mode`);
  theme.title = `Theme: ${currentTheme}`;
}

theme?.addEventListener("click", () => {
  currentTheme = themes[(themes.indexOf(currentTheme) + 1) % themes.length];
  applyTheme();
  try { localStorage.setItem("team-connect-theme", currentTheme); } catch {}
});
applyTheme();
if (theme) theme.hidden = false;
