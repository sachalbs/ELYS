// Status check + DOM dump trigger.
const CONNECTABLE_HOSTS = [
  "app.pennylane.com", "pennylane.com", "cegid.com",
  "quadra.cegid.com", "silae.fr", "my.silae.fr",
];

function activeTab() {
  return new Promise((resolve) => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => resolve(tabs[0]));
  });
}

async function refreshStatus() {
  const dot = document.getElementById("dot");
  const label = document.getElementById("label");
  const tab = await activeTab();
  let host = "";
  try { host = new URL(tab && tab.url ? tab.url : "").hostname; } catch {}
  if (CONNECTABLE_HOSTS.includes(host)) {
    dot.classList.add("on");
    label.textContent = "Connecté : " + host;
  } else {
    label.textContent = "Ouvre Pennylane, Cegid ou Silae";
  }
}

document.getElementById("dump").addEventListener("click", async () => {
  const btn = document.getElementById("dump");
  const result = document.getElementById("dump-result");
  const tab = await activeTab();
  if (!tab || !tab.id) {
    result.className = "hint err";
    result.textContent = "Aucun onglet actif.";
    return;
  }
  btn.disabled = true;
  result.className = "hint";
  result.textContent = "Capture en cours…";

  chrome.tabs.sendMessage(tab.id, { type: "dump" }, (resp) => {
    btn.disabled = false;
    if (chrome.runtime.lastError) {
      result.className = "hint err";
      result.textContent =
        "Page non instrumentée. Ouvre un SaaS connecté (Pennylane, Cegid, Silae) puis recommence.";
      return;
    }
    if (resp && resp.ok) {
      const kb = Math.round((resp.bytes || 0) / 1024);
      result.className = "hint ok";
      result.textContent = `Capturé : ${resp.filename} (${kb} Ko). Passe-le à elys-eval.`;
    } else {
      result.className = "hint err";
      result.textContent = "Échec : " + ((resp && resp.error) || "inconnu");
    }
  });
});

refreshStatus();
