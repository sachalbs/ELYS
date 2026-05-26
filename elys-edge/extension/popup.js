// Minimal status check: is the active tab a connectable app?
const CONNECTABLE_HOSTS = [
  "app.pennylane.com", "pennylane.com", "cegid.com",
  "quadra.cegid.com", "silae.fr", "my.silae.fr",
];

chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
  const dot = document.getElementById("dot");
  const label = document.getElementById("label");
  const url = tabs[0] && tabs[0].url ? tabs[0].url : "";
  let host = "";
  try { host = new URL(url).hostname; } catch {}
  if (CONNECTABLE_HOSTS.includes(host)) {
    dot.classList.add("on");
    label.textContent = "Connecté : " + host;
  } else {
    label.textContent = "Ouvre Pennylane, Cegid ou Silae";
  }
});
