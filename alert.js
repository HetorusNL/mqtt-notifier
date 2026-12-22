const el = (id) => document.getElementById(id);

// Must match REPLY_WINDOW_MS in background.js: the organizer stops listening after this.
const REPLY_WINDOW_MS = 60000;

let timer = null;
let remaining = 0;
let paused = false;
let shownAlertAt = null;
let replyTimer = null;
let replyError = '';

async function render() {
  const { lastAlert } = await chrome.storage.session.get('lastAlert');
  const { config = {} } = await chrome.storage.local.get('config');
  if (!lastAlert) return;

  const rule = (config.rules ?? []).find((r) => r.id === lastAlert.ruleId);
  const gif = el('gif');
  gif.hidden = !rule?.gif;
  if (rule?.gif && gif.src !== rule.gif) gif.src = rule.gif;

  document.title = lastAlert.title;
  el('title').textContent = lastAlert.title;
  el('payload').textContent = lastAlert.message;
  el('payload').hidden = !lastAlert.message;
  el('meta').textContent = [lastAlert.topic, lastAlert.type, new Date(lastAlert.at).toLocaleString()].filter(Boolean).join(' · ');

  // Only a new alert restarts the auto-close countdown, not an update such as "replied".
  if (lastAlert.at !== shownAlertAt) {
    shownAlertAt = lastAlert.at;
    replyError = '';
    startCountdown(config.popupSeconds ?? 15);
  }
  renderReply(lastAlert);
}

function renderReply(alert) {
  clearTimeout(replyTimer);
  const left = alert.at + REPLY_WINDOW_MS - Date.now();
  // No button for the organizer's own alert, alerts without a reply topic, or once the organizer stopped listening.
  const canReply = Boolean(alert.replyTo) && !alert.own && (alert.replied || left > 0);
  const button = el('imin');
  button.hidden = !canReply;
  el('dismiss').classList.toggle('primary', !canReply);
  if (!canReply) return;

  button.disabled = alert.replied;
  button.textContent = alert.replied ? '✓ You\'re in' : 'I\'m in';
  button.title = replyError;
  if (!alert.replied) replyTimer = setTimeout(() => renderReply(alert), left);
}

async function sendImIn() {
  const button = el('imin');
  const { lastAlert } = await chrome.storage.session.get('lastAlert');
  if (!lastAlert) return;
  button.disabled = true;
  button.textContent = 'Sending…';
  const result = await chrome.runtime.sendMessage({ type: 'imIn', id: lastAlert.id });
  // On success the background marks the alert as replied, which re-renders the button.
  if (!result?.ok) {
    replyError = result?.error ?? 'Sending failed.';
    button.disabled = false;
    button.textContent = 'Retry';
    button.title = replyError;
    el('countdown').textContent = replyError;
  }
}

function startCountdown(seconds) {
  clearInterval(timer);
  timer = null;
  remaining = seconds;
  if (!seconds) {
    el('countdown').textContent = '';
    return;
  }
  updateCountdown();
  timer = setInterval(() => {
    if (paused) return;
    remaining--;
    if (remaining <= 0) window.close();
    updateCountdown();
  }, 1000);
}

function updateCountdown() {
  if (!timer) return;
  el('countdown').textContent = paused ? 'Paused' : `Closes in ${remaining} s`;
}

// Pause auto-close while the user is looking at / hovering the window.
document.body.addEventListener('mouseenter', () => { paused = true; updateCountdown(); });
document.body.addEventListener('mouseleave', () => { paused = false; updateCountdown(); });

el('imin').addEventListener('click', sendImIn);
el('dismiss').addEventListener('click', () => window.close());
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') window.close(); });

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes.lastAlert) render();
});

render();
