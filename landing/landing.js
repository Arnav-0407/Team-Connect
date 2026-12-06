document.documentElement.classList.add("js");

const menu = document.querySelector(".menu-toggle");
const navigation = document.querySelector("#site-nav");
const desktop = matchMedia("(min-width: 48rem)");
menu.hidden = false;

function setMenu(open) {
  navigation.classList.toggle("open", open);
  menu.setAttribute("aria-expanded", String(open));
  menu.setAttribute("aria-label", open ? "Close navigation" : "Open navigation");
}

menu.addEventListener("click", () => setMenu(menu.getAttribute("aria-expanded") !== "true"));
navigation.addEventListener("click", event => {
  const link = event.target.closest("a");
  if (link && !desktop.matches) {
    setMenu(false);
    const target = document.getElementById(link.hash.slice(1));
    if (target) {
      target.tabIndex = -1;
      target.focus({ preventScroll: true });
    }
  }
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && menu.getAttribute("aria-expanded") === "true") {
    setMenu(false);
    menu.focus();
  }
});
desktop.addEventListener("change", () => setMenu(false));

const theme = document.querySelector(".theme-toggle");
const themes = ["system", "light", "dark"];
let savedTheme;
try { savedTheme = localStorage.getItem("team-connect-theme"); } catch {}
let currentTheme = themes.includes(savedTheme) ? savedTheme : "system";

function applyTheme() {
  const next = themes[(themes.indexOf(currentTheme) + 1) % themes.length];
  if (currentTheme === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = currentTheme;
  theme.setAttribute("aria-label", `Theme: ${currentTheme}. Switch to ${next} mode`);
  theme.title = `Theme: ${currentTheme}`;
}

theme.addEventListener("click", () => {
  currentTheme = themes[(themes.indexOf(currentTheme) + 1) % themes.length];
  applyTheme();
  try { localStorage.setItem("team-connect-theme", currentTheme); } catch {}
});
applyTheme();
theme.hidden = false;

const workspaceStage = document.querySelector(".workspace-stage");
const workspaceTilt = matchMedia("(min-width: 48rem) and (hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)");
let tiltFrame = 0;
let pointerX = 0;
let pointerY = 0;

function resetWorkspaceTilt() {
  cancelAnimationFrame(tiltFrame);
  tiltFrame = 0;
  workspaceStage.classList.remove("is-tilting");
  workspaceStage.style.removeProperty("--tilt-x");
  workspaceStage.style.removeProperty("--tilt-y");
}

workspaceStage.addEventListener("pointermove", event => {
  if (!workspaceTilt.matches || event.pointerType !== "mouse") return;
  pointerX = event.clientX;
  pointerY = event.clientY;
  if (tiltFrame) return;

  tiltFrame = requestAnimationFrame(() => {
    tiltFrame = 0;
    const bounds = workspaceStage.getBoundingClientRect();
    const x = (pointerX - bounds.left) / bounds.width - .5;
    const y = (pointerY - bounds.top) / bounds.height - .5;
    workspaceStage.classList.add("is-tilting");
    workspaceStage.style.setProperty("--tilt-x", `${Math.max(-4, Math.min(4, -y * 8))}deg`);
    workspaceStage.style.setProperty("--tilt-y", `${Math.max(-6, Math.min(6, x * 12))}deg`);
  });
});
workspaceStage.addEventListener("pointerleave", resetWorkspaceTilt);
workspaceStage.addEventListener("pointercancel", resetWorkspaceTilt);
workspaceTilt.addEventListener("change", resetWorkspaceTilt);

document.querySelector("#year").textContent = new Date().getFullYear();

if ("IntersectionObserver" in window && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      entry.target.classList.remove("awaiting");
      observer.unobserve(entry.target);
    }
  }, { rootMargin: "0px 0px 64px 0px" });
  for (const section of document.querySelectorAll(".reveal")) {
    if (section.getBoundingClientRect().top > innerHeight) section.classList.add("awaiting");
    observer.observe(section);
  }
}

const backToTop = document.querySelector(".back-top");
function updateBackToTop() { backToTop.hidden = scrollY < 400; }
window.addEventListener("scroll", updateBackToTop, { passive: true });
updateBackToTop();

// Connect a consent-aware provider to this queue. Events carry no contact details.
window.dataLayer = window.dataLayer || [];
for (const link of document.querySelectorAll("[data-source]")) {
  link.addEventListener("click", () => {
    window.dataLayer.push({ event: "access_cta_clicked", source: link.dataset.source });
  });
}

const feedbackMenu = document.querySelector(".feedback-menu");
const feedbackSummary = feedbackMenu.querySelector("summary");
const feedbackDialog = document.querySelector("#feedback-dialog");
const feedbackForm = feedbackDialog.querySelector("form");
const feedbackError = document.querySelector("#feedback-form-error");
const feedbackSubmit = feedbackForm.querySelector('[type="submit"]');
feedbackMenu.hidden = false;

document.querySelector("#open-feedback").addEventListener("click", () => {
  feedbackMenu.open = false;
  if (!desktop.matches) setMenu(false);
  feedbackDialog.showModal();
});
document.querySelector("#close-feedback").addEventListener("click", () => feedbackDialog.close());
feedbackDialog.addEventListener("close", () => (desktop.matches ? feedbackSummary : menu).focus());

document.addEventListener("click", event => {
  if (!feedbackMenu.contains(event.target)) feedbackMenu.open = false;
});
feedbackMenu.addEventListener("keydown", event => {
  if (event.key === "Escape" && feedbackMenu.open) {
    event.stopPropagation();
    feedbackMenu.open = false;
    feedbackSummary.focus();
  }
});

feedbackForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (feedbackSubmit.disabled) return;
  feedbackSubmit.disabled = true;
  feedbackError.hidden = true;
  try {
    const response = await fetch(feedbackForm.action, {
      method: "POST",
      headers: { Accept: "application/json" },
      body: new URLSearchParams(new FormData(feedbackForm)),
      signal: AbortSignal.timeout(10000)
    });
    const result = await response.json();
    if (response.ok) {
      location.assign(result.redirect);
      return;
    }
    feedbackError.textContent = result.message;
  } catch {
    feedbackError.textContent = "Feedback couldn’t be posted. Try again in a moment.";
  } finally {
    feedbackSubmit.disabled = false;
  }
  feedbackError.hidden = false;
});
