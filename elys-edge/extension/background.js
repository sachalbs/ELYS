// ELYS background service worker.
//
// Owns the native-messaging port to the local host (elys-nm-host) and routes:
//   brain command  -> content script  (RequestSnapshot / Execute)
//   content result -> brain           (Snapshot / ActionDone)
//   tab changes    -> brain           (TabsUpdate)
//
// Wire protocol mirrors elys_core::ipc::{ExtEvent, ExtCommand}.

const NATIVE_HOST = "app.elys.nm_host";

// Must mirror orchestrator::CONNECTABLE_HOSTS on the Rust side.
const CONNECTABLE_HOSTS = [
  "app.pennylane.com",
  "pennylane.com",
  "cegid.com",
  "quadra.cegid.com",
  "silae.fr",
  "my.silae.fr",
];

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function isConnectable(url) {
  return CONNECTABLE_HOSTS.includes(hostOf(url));
}

let port = null;

function connect() {
  if (port) return port;
  port = chrome.runtime.connectNative(NATIVE_HOST);
  port.onMessage.addListener(onBrainCommand);
  port.onDisconnect.addListener(() => {
    console.warn("[elys] native host disconnected", chrome.runtime.lastError);
    port = null;
    // Reconnect with backoff on next event.
  });
  // Announce current tabs right away.
  pushTabs();
  return port;
}

function send(event) {
  const p = connect();
  try {
    p.postMessage(event);
  } catch (e) {
    console.warn("[elys] postMessage failed", e);
    port = null;
  }
}

async function pushTabs() {
  const tabs = await chrome.tabs.query({});
  const payload = tabs
    .filter((t) => t.url)
    .map((t) => ({
      tab_id: t.id,
      url: t.url,
      title: t.title || "",
      connectable: isConnectable(t.url),
    }));
  send({ event: "tabs_update", tabs: payload });
}

// brain -> extension
async function onBrainCommand(msg) {
  switch (msg.command) {
    case "request_snapshot": {
      const snapshot = await askContent(msg.tab_id, { type: "snapshot" });
      if (snapshot) send({ event: "snapshot", snapshot });
      break;
    }
    case "execute": {
      const result = await askContent(msg.tab_id, {
        type: "execute",
        snapshot_id: msg.snapshot_id,
        action: msg.action,
      });
      send({
        event: "action_done",
        request_id: msg.request_id,
        result: result || { ok: false, error: "no response from page" },
      });
      break;
    }
    default:
      console.warn("[elys] unknown command", msg);
  }
}

// Round-trip a message to the content script of a given tab.
function askContent(tabId, message) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, message, (resp) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
      } else {
        resolve(resp);
      }
    });
  });
}

chrome.tabs.onUpdated.addListener((_id, info) => {
  if (info.status === "complete" || info.url) pushTabs();
});
chrome.tabs.onActivated.addListener(pushTabs);
chrome.tabs.onRemoved.addListener(pushTabs);
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
