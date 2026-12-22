// Background: holds the MQTT connection and raises alerts for matching messages.
// Chrome runs this as a service worker; Firefox runs it as an event page (manifest "background.scripts",
// which already loads mqtt.min.js, and has no importScripts).
// Chrome keeps an MV3 service worker alive while its WebSocket has traffic at least every 30 s,
// which is why the MQTT keepalive below is 20 s.
if (typeof importScripts === 'function') importScripts('lib/mqtt.min.js');

// Firefox unloads the event page after 30 s without extension API activity and ignores WebSocket
// traffic; any API call resets that idle timer.
setInterval(() => chrome.runtime.getPlatformInfo(), 20000);

const DEFAULT_CONFIG = {
  brokerUrl: '',
  username: '',
  password: '',
  clientId: '',
  encryptionKey: '',
  requireEncrypted: false,
  ignoreRetained: true,
  showNotification: true,
  showPopup: true,
  popupSeconds: 15,
  popupWidth: 380,
  popupHeight: 440,
  rules: [],
};

const isFirefox = navigator.userAgent.includes('Firefox');

// "I'm in" replies go to a per-alert topic under this prefix, which only the organizer subscribes to,
// and only for REPLY_WINDOW_MS after sending. Replies outside that window are simply lost.
const REPLY_PREFIX = 'mqtt-notifier/replies/';
const REPLY_WINDOW_MS = 60000;

// Encrypted messages older than this (or this far in the future) are dropped, and so are repeats within it, so a
// recorded message can't be replayed. Also the clock difference allowed between sender and receiver.
const MAX_MESSAGE_AGE_MS = 5 * 60000;

let client = null;
let connectSeq = 0;
let popupTask = Promise.resolve();
let sentTask = Promise.resolve();
let messageTask = Promise.resolve();

async function getConfig() {
  const { config } = await chrome.storage.local.get('config');
  return { ...DEFAULT_CONFIG, ...config };
}

async function setStatus(state, detail = '') {
  await chrome.storage.session.set({ status: { state, detail, at: Date.now() } });
  await updateBadge();
}

async function updateBadge() {
  const { status } = await chrome.storage.session.get('status');
  const state = status?.state;
  // Connection problems take precedence: while disconnected, nothing arrives whether paused or not.
  const connected = (await isPaused()) ? 'zZ' : '';
  const badge = { connected, connecting: '…', offline: 'off', error: '!', unconfigured: '?' }[state] ?? '';
  chrome.action.setBadgeText({ text: badge });
  chrome.action.setBadgeBackgroundColor({ color: state === 'error' ? '#c0392b' : '#7f8c8d' });
}

// Set by the toolbar popup. Kept in local storage, so a pause survives a browser restart.
async function isPaused() {
  const { pausedUntil = 0 } = await chrome.storage.local.get('pausedUntil');
  return Date.now() < pausedUntil;
}

async function connect() {
  const seq = ++connectSeq;
  if (client) {
    client.removeAllListeners();
    client.end(true);
    client = null;
  }

  const cfg = await getConfig();
  // A newer connect() started while we were reading the config; let that one win.
  if (seq !== connectSeq) return;

  const topics = [...new Set(cfg.rules.map((r) => r.topic.trim()).filter(Boolean))];
  if (!cfg.brokerUrl || topics.length === 0) {
    setStatus('unconfigured', 'Set a broker URL and at least one rule in the settings.');
    return;
  }

  setStatus('connecting', cfg.brokerUrl);
  const c = mqtt.connect(cfg.brokerUrl, {
    username: cfg.username || undefined,
    password: cfg.password || undefined,
    clientId: cfg.clientId || `mqtt-notifier-${crypto.randomUUID().slice(0, 8)}`,
    keepalive: 20,
    // 'auto' runs the keepalive timer in a blob: Web Worker when in a page (Firefox's event page),
    // which the extension CSP blocks, so pings would silently never be sent.
    timerVariant: 'native',
    reconnectPeriod: 5000,
    connectTimeout: 10000,
    clean: true,
  });
  client = c;

  c.on('connect', async () => {
    // After a reconnect (or a restarted worker), keep listening for replies to alerts still in their window.
    const replyTopics = (await getSent()).map((s) => s.replyTo);
    c.subscribe([...topics, ...replyTopics], { qos: 0 }, (err) => {
      if (err) setStatus('error', `Subscribe failed: ${err.message}`);
      else setStatus('connected', `${cfg.brokerUrl}\n${topics.join('\n')}`);
    });
  });
  c.on('reconnect', () => setStatus('connecting', `Reconnecting to ${cfg.brokerUrl}…`));
  c.on('offline', () => setStatus('offline', 'Connection lost, retrying…'));
  c.on('error', (err) => setStatus('error', err.message));
  c.on('message', (topic, payload, packet) => onMessage(cfg, topic, payload, packet));
}

function onMessage(cfg, topic, payload, packet) {
  // Retained messages arrive on every (re)connect; alerting on them would repeat old alarms.
  if (packet.retain && cfg.ignoreRetained) return;

  // Decrypting is asynchronous; serialized so messages keep their order and a repeat can't slip past the replay check.
  messageTask = messageTask.then(() => handleMessage(cfg, topic, payload.toString()))
    .catch((err) => console.error('Handling a message failed', err));
  return messageTask;
}

async function handleMessage(cfg, topic, received) {
  let raw = received;
  const envelope = parseEnvelope(received);
  if (envelope) {
    try {
      raw = await decryptMessage(cfg.encryptionKey, topic, envelope);
    } catch (err) {
      // console.info, because Chrome lists warnings and errors on the extensions page as extension errors.
      console.info(`Ignored an encrypted message on "${topic}": ${err.message}`);
      return;
    }
  } else if (cfg.requireEncrypted) {
    console.info(`Ignored an unencrypted message on "${topic}": only encrypted messages are accepted.`);
    return;
  }

  // Replies are silent: they only update the organizer's overview, even if a rule's filter (e.g. "#") covers them.
  if (topic.startsWith(REPLY_PREFIX)) {
    await onReply(topic, raw);
    return;
  }
  const msg = parsePayload(raw);
  const rule = cfg.rules.find((r) => topicMatches(r.topic.trim(), topic) && ruleMatches(r.match, msg));
  if (rule) await showAlert(cfg, rule, topic, msg);
}

// Encrypted messages are JSON: {"enc": "A256GCM", "iv": "<base64>", "data": "<base64>"}.
function parseEnvelope(raw) {
  try {
    const data = JSON.parse(raw);
    if (typeof data?.enc === 'string' && typeof data.iv === 'string' && typeof data.data === 'string') return data;
  } catch {
    // Not JSON.
  }
  return null;
}

function toBase64(bytes) {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function fromBase64(text) {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

async function importKey(key) {
  let bytes;
  try {
    bytes = fromBase64(key);
  } catch {
    // Reported below.
  }
  if (bytes?.length !== 32) throw new Error('The encryption key in the settings is not valid.');
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

// The topic is authenticated along with the message, so an encrypted message can't be copied to another topic.
function cipherParams(iv, topic) {
  return { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(topic) };
}

async function encryptMessage(key, topic, payload) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = new TextEncoder().encode(JSON.stringify({ ...payload, sentAt: Date.now() }));
  const data = await crypto.subtle.encrypt(cipherParams(iv, topic), await importKey(key), plain);
  return JSON.stringify({ enc: 'A256GCM', iv: toBase64(iv), data: toBase64(new Uint8Array(data)) });
}

async function decryptMessage(key, topic, { enc, iv, data }) {
  if (!key) throw new Error('no encryption key is set.');
  if (enc !== 'A256GCM') throw new Error('unknown encryption method.');
  const cryptoKey = await importKey(key);
  let text;
  try {
    const plain = await crypto.subtle.decrypt(cipherParams(fromBase64(iv), topic), cryptoKey, fromBase64(data));
    text = new TextDecoder().decode(plain);
  } catch {
    throw new Error('it could not be decrypted (different key, or damaged message).');
  }

  const now = Date.now();
  const { sentAt } = JSON.parse(text);
  if (!(Math.abs(now - sentAt) <= MAX_MESSAGE_AGE_MS)) {
    throw new Error('it is too old, or the clock of this computer or the sender is wrong.');
  }
  // Remembered until the message is too old to be accepted anyway. The IV is unique per message.
  const { seenMessages = {} } = await chrome.storage.session.get('seenMessages');
  if (iv in seenMessages) throw new Error('it was already received.');
  const recent = Object.entries(seenMessages).filter(([, at]) => now - at <= MAX_MESSAGE_AGE_MS);
  await chrome.storage.session.set({ seenMessages: { ...Object.fromEntries(recent), [iv]: sentAt } });
  return text;
}

// Messages in our format are JSON: {"type": "nyan_surf", "message": "text to show"}, plus "id" and "replyTo"
// when sent from the toolbar popup. Anything else (plain text, other JSON) is treated as a raw message.
function parsePayload(raw) {
  try {
    const data = JSON.parse(raw);
    if (data && typeof data === 'object' && !Array.isArray(data) && ('type' in data || 'message' in data)) {
      return {
        structured: true, type: String(data.type ?? ''), message: String(data.message ?? ''), raw,
        id: typeof data.id === 'string' ? data.id : '',
        replyTo: validReplyTopic(data.replyTo) ? data.replyTo : '',
      };
    }
  } catch {
    // Not JSON.
  }
  return { structured: false, type: '', message: raw, raw, id: '', replyTo: '' };
}

// Only our own reply topics are accepted, so a crafted alert can't make receivers publish their
// username to an arbitrary topic (such as a machine's command topic).
function validReplyTopic(topic) {
  return typeof topic === 'string' && topic.startsWith(REPLY_PREFIX) && topic.length <= 200 && !/[+#]/.test(topic);
}

async function getSent() {
  const { sent = [] } = await chrome.storage.session.get('sent');
  return sent.filter((s) => Date.now() - s.at < REPLY_WINDOW_MS);
}

function updateSent(change) {
  // Serialized, so a burst of replies doesn't lose updates to concurrent read-modify-writes.
  sentTask = sentTask.then(async () => {
    const sent = await getSent();
    await chrome.storage.session.set({ sent: change(sent) ?? sent });
  }).catch((err) => console.error('Updating sent alerts failed', err));
  return sentTask;
}

function onReply(topic, raw) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return;
  }
  if (typeof data?.inReplyTo !== 'string') return;
  return updateSent((sent) => {
    const alert = sent.find((s) => s.id === data.inReplyTo && s.replyTo === topic);
    if (!alert) return;
    // Keyed per installation, so people sharing one broker account are still counted separately.
    const name = String(data.from || 'anonymous').slice(0, 100);
    alert.replies[String(data.client || name).slice(0, 100)] = name;
  });
}

async function getInstanceId() {
  const { instanceId } = await chrome.storage.local.get('instanceId');
  if (instanceId) return instanceId;
  const id = crypto.randomUUID();
  await chrome.storage.local.set({ instanceId: id });
  return id;
}

function ruleMatches(pattern, msg) {
  if (!pattern) return true;
  // The type must match completely, so rule "nyan" doesn't fire for type "nyan_surf";
  // raw messages are searched, as they have no type to compare against.
  return msg.structured ? fullMatch(pattern, msg.type) : payloadMatches(pattern, msg.raw);
}

function topicMatches(filter, topic) {
  const f = filter.split('/');
  const t = topic.split('/');
  for (let i = 0; i < f.length; i++) {
    if (f[i] === '#') return true;
    if (i >= t.length) return false;
    if (f[i] !== '+' && f[i] !== t[i]) return false;
  }
  return f.length === t.length;
}

function payloadMatches(pattern, text) {
  try {
    return new RegExp(pattern).test(text);
  } catch {
    // Not a valid regex: fall back to a plain substring match.
    return text.includes(pattern);
  }
}

function fullMatch(pattern, text) {
  // Identical text always matches, so a message sent for a regex rule (type "alarm|fault") triggers that rule.
  if (text === pattern) return true;
  try {
    return new RegExp(`^(?:${pattern})$`).test(text);
  } catch {
    return text === pattern;
  }
}

function fillTemplate(template, values) {
  return template.replace(/\{(topic|type|message|payload)\}/g, (_, key) => values[key] ?? '');
}

async function showAlert(cfg, rule, topic, msg) {
  const title = fillTemplate(rule.title || 'MQTT: {topic}', { topic, type: msg.type, message: msg.message, payload: msg.raw });
  // The organizer also receives their own alert; it gets no "I'm in" button.
  const own = Boolean(msg.id) && (await getSent()).some((s) => s.id === msg.id);
  // Only the rule id is stored; the alert window reads the (possibly large) GIF from the config.
  await chrome.storage.session.set({
    lastAlert: {
      ruleId: rule.id, title, topic, type: msg.type, message: msg.message, at: Date.now(),
      id: msg.id ?? '', replyTo: msg.replyTo ?? '', own, replied: false,
    },
  });

  // Silent alerts show only a notification without sound: it appears on top without taking focus, which an extension
  // window can't do. Clicking it still opens the alert.
  const silent = Boolean(rule.silent) || (await isPaused());
  // A silent alert that would have opened the window falls back to a notification, so it never goes unseen.
  if (cfg.showNotification || (silent && cfg.showPopup)) {
    chrome.notifications.create({
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title,
      message: (msg.message || msg.type || topic).slice(0, 250),
      // Firefox rejects any option besides type, title, message and iconUrl, so it can't mute the sound.
      ...(isFirefox ? {} : { priority: 2, silent }),
    });
  }
  if (cfg.showPopup && !silent) openPopup(cfg);
}

function openPopup(cfg) {
  // Serialize so a burst of messages reuses one window instead of opening several.
  popupTask = popupTask.then(() => openPopupNow(cfg)).catch((err) => console.error('Alert window failed', err));
  return popupTask;
}

async function openPopupNow(cfg) {
  const { popupWindowId } = await chrome.storage.session.get('popupWindowId');
  if (popupWindowId != null) {
    try {
      await chrome.windows.update(popupWindowId, { focused: true, drawAttention: true });
      return;
    } catch {
      // Window was closed; open a new one.
    }
  }

  const width = cfg.popupWidth;
  const height = cfg.popupHeight;
  let left;
  let top;
  try {
    const area = await primaryWorkArea();
    left = area.left + area.width - width - 16;
    top = area.top + area.height - height - 16;
  } catch {
    // Let the browser choose the position.
  }

  const win = await chrome.windows.create({ url: 'alert.html', type: 'popup', width, height, left, top, focused: true });
  await chrome.storage.session.set({ popupWindowId: win.id });
}

async function primaryWorkArea() {
  if (chrome.system?.display) {
    const displays = await chrome.system.display.getInfo();
    return (displays.find((d) => d.isPrimary) ?? displays[0]).workArea;
  }
  // Firefox has no system.display, but its event page is a document with a screen object.
  return { left: screen.availLeft ?? 0, top: screen.availTop ?? 0, width: screen.availWidth, height: screen.availHeight };
}

chrome.windows.onRemoved.addListener(async (windowId) => {
  const { popupWindowId } = await chrome.storage.session.get('popupWindowId');
  if (windowId === popupWindowId) await chrome.storage.session.remove('popupWindowId');
});

chrome.notifications.onClicked.addListener(async (notificationId) => {
  chrome.notifications.clear(notificationId);
  openPopup(await getConfig());
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.config) connect();
  if (area === 'local' && changes.pausedUntil) {
    updateBadge();
    // Only clears the badge; alerts compare against the time themselves.
    const until = changes.pausedUntil.newValue ?? 0;
    if (until > Date.now()) chrome.alarms.create('pauseEnd', { when: until });
    else chrome.alarms.clear('pauseEnd');
  }
});

// Everything the extension sends goes through here, so nothing leaves unencrypted once a key is set.
async function publish(topic, data) {
  const cfg = await getConfig();
  let payload;
  if (cfg.encryptionKey) {
    try {
      payload = await encryptMessage(cfg.encryptionKey, topic, data);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  } else if (cfg.requireEncrypted) {
    return { ok: false, error: 'Only encrypted messages are allowed, but no encryption key is set.' };
  } else {
    payload = JSON.stringify(data);
  }
  if (!client?.connected) return { ok: false, error: 'Not connected to the broker.' };

  // QoS 1 so the callback only fires once the broker has acknowledged the message.
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ok: false, error: 'The broker did not acknowledge the message in time.' }), 10000);
    client.publish(topic, payload, { qos: 1 }, (err) => {
      clearTimeout(timer);
      resolve(err ? { ok: false, error: err.message } : { ok: true });
    });
  });
}

async function sendAlert(topic, type, message) {
  if (!topic || /[+#]/.test(topic)) return { ok: false, error: 'Topic must not be empty or contain + or #.' };
  if (!client?.connected) return { ok: false, error: 'Not connected to the broker.' };

  const id = crypto.randomUUID();
  const replyTo = REPLY_PREFIX + id;
  // Recorded and subscribed before publishing, so our own copy of the alert is recognized and no
  // early reply is missed.
  await updateSent((sent) => [...sent, { id, replyTo, topic, type, message: message ?? '', at: Date.now(), replies: {} }]);
  const c = client;
  c.subscribe(replyTo, { qos: 0 });
  setTimeout(() => {
    if (client === c) c.unsubscribe(replyTo);
    updateSent(() => undefined); // getSent() drops the expired alert
  }, REPLY_WINDOW_MS + 1000);

  const payload = { ...(type ? { type } : {}), message: message ?? '', id, replyTo };
  const result = await publish(topic, payload);
  if (!result.ok) {
    c.unsubscribe(replyTo);
    await updateSent((sent) => sent.filter((s) => s.id !== id));
  }
  return result;
}

async function sendImIn(alertId) {
  const { lastAlert } = await chrome.storage.session.get('lastAlert');
  if (!lastAlert?.replyTo || lastAlert.id !== alertId || lastAlert.own) return { ok: false, error: 'This alert takes no replies.' };
  if (Date.now() - lastAlert.at > REPLY_WINDOW_MS) return { ok: false, error: 'Too late: replies are only accepted for 1 minute.' };

  const cfg = await getConfig();
  const reply = { inReplyTo: alertId, from: cfg.username || 'anonymous', client: await getInstanceId() };
  const result = await publish(lastAlert.replyTo, reply);
  if (result.ok) {
    const { lastAlert: current } = await chrome.storage.session.get('lastAlert');
    if (current?.id === alertId) await chrome.storage.session.set({ lastAlert: { ...current, replied: true } });
  }
  return result;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === 'reconnect') connect();
  if (msg.type === 'test') {
    getConfig().then((cfg) => {
      const rule = cfg.rules.find((r) => r.id === msg.ruleId);
      if (!rule) return;
      const message = msg.payload ?? 'Test message';
      const test = { structured: true, type: rule.match, message, raw: JSON.stringify({ type: rule.match, message }) };
      showAlert(cfg, rule, rule.topic.replace(/[+#]/g, 'test'), test);
    });
  }
  if (msg.type === 'publish') {
    sendAlert(msg.topic, msg.msgType, msg.message).then(sendResponse);
    // Keeps the response channel open for the async reply (Chrome ignores a returned promise).
    return true;
  }
  if (msg.type === 'imIn') {
    sendImIn(msg.id).then(sendResponse);
    return true;
  }
});

// Registering these makes Chrome start the worker when the browser starts / the extension updates;
// the connection itself is opened by the top-level connect() below.
chrome.runtime.onStartup.addListener(() => {});
chrome.runtime.onInstalled.addListener(() => {});

// Watchdog: if the worker was ever stopped anyway, the alarm wakes it and reconnects.
chrome.alarms.get('watchdog').then((alarm) => {
  if (!alarm) chrome.alarms.create('watchdog', { periodInMinutes: 1 });
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'watchdog' && !client) connect();
  if (alarm.name === 'pauseEnd') updateBadge();
});

connect();
