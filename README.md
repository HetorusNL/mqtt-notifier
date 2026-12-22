# MQTT Notifier

Browser extension (Manifest V3) for Chrome, Edge and Firefox that subscribes to an MQTT broker over WebSockets and, when a message matches a rule, shows:

- a system notification (static image), and/or
- a small, focused alert window in the bottom-right corner that can play an **animated GIF**.

From the toolbar icon you can also **send** a real MQTT message to one of the configured topics, with optional message text.

Runs on Windows, macOS, Linux and ChromeOS — anywhere Chrome, Edge or Firefox (140+) runs. No tab needs to be open; the browser just has to be running.

## Install

### Chrome / Edge (unpacked)

1. Open `chrome://extensions` (or `edge://extensions`).
2. Enable **Developer mode**.
3. **Load unpacked** → select this folder.
4. Click the extension icon → **Open settings**.

### Firefox

- **Quick try (temporary):** open `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…** → select `manifest.json` in this folder. Firefox removes it again when it restarts.
- **Permanent:** release Firefox only installs signed add-ons. Sign it for free as an *unlisted* (self-distributed) add-on on [addons.mozilla.org](https://addons.mozilla.org/developers/) — e.g. `npx web-ext sign --channel=unlisted --api-key=… --api-secret=…` — and install the resulting `.xpi`. Alternatively, Firefox Developer Edition / Nightly / ESR accept unsigned add-ons after setting `xpinstall.signatures.required` to `false` in `about:config`.

The settings page opens via the toolbar popup (**Open settings**) or `about:addons` → MQTT Notifier → **Preferences**.

The single `manifest.json` serves both browsers, so each one logs a harmless warning for the other's keys (Chrome: `background.scripts`, `browser_specific_settings`; Firefox: `background.service_worker`, `system.display`).

## Configure

- **WebSocket URL** — e.g. `wss://broker.example.com:8884/mqtt` or `ws://192.168.1.10:9001`.
- **Encryption key** — optional shared key; see [Encryption](#encryption).
- **Rules** — topic filter (`+`/`#` wildcards), a **type**, title template (`{topic}`, `{type}`, `{message}`, `{payload}` = raw) and a GIF (URL or uploaded file). First matching rule wins.
- **Silent** on a rule — matching messages don't open the alert window; only a system notification without sound appears (see [Pausing and silent rules](#pausing-and-silent-rules)).
- **Save & test** on a rule fires a fake alert for that rule.

## Message format

Messages are JSON with a `type` and a `message`:

```json
{"type": "nyan_surf", "message": "something something"}
```

- A rule's **type** must match the message's `type` exactly (a regex such as `alarm|fault` also works; empty = every message).
- The `message` is what the notification and alert window show.
- Plain-text or other messages (without `type`/`message`) still work: the rule's type is then searched in the whole text, and the whole text is shown.

Example from the command line:

```
mosquitto_pub -h broker.hivemq.com -t machine/alarm -m '{"type":"1337","message":"hello"}'
```

## Sending messages

Click the toolbar icon, pick a rule, type a message and press **Send** (or Ctrl+Enter). The rule's topic and type are sent along automatically, so everyone with the same rule gets the alert with your message. Messages are published with QoS 1, so "Sent" means the broker acknowledged it. Wildcard topics are made concrete: `+` becomes `notifier` (`machine/+/status` → `machine/notifier/status`) and a trailing `/#` is dropped (`fun/#` → `fun`). The popup remembers the last rule and message.

## "I'm in" replies

Alerts sent from the toolbar popup can be answered:

- Receivers get an **I'm in** button in the alert window (click the notification to bring the window to the front). Clicking it silently sends their **broker username** (or `anonymous` when none is set) to the sender. The button is available for 1 minute after the alert arrives.
- The sender (organizer) sees who is in under **Sent** in the toolbar popup, for 1 minute after sending. Replies don't show a notification or window. The organizer gets no button on their own alert.
- People sharing one broker account are counted separately per installation (e.g. `shared ×2`).
- Nothing is stored on the broker: replies that arrive after the minute, or while the sender is offline, are lost.

Under the hood the alert carries an `id` and a `replyTo` topic (`mqtt-notifier/replies/<id>`), which only the sender subscribes to, for that minute:

```json
{"type": "nyan_surf", "message": "Who's going surfing?", "id": "7f3a…", "replyTo": "mqtt-notifier/replies/7f3a…"}
{"inReplyTo": "7f3a…", "from": "Bart", "client": "<installation id>"}
```

Only `replyTo` topics under `mqtt-notifier/replies/` are accepted, so a crafted alert can't make receivers publish to other topics.

## Encryption

`wss://` only protects the connection to the broker: the broker and anyone else subscribed to a topic can still read the messages. To prevent that, press **Generate** under **Encryption** in the settings, save, and give everyone the same key (**Copy**) through a private channel, not over MQTT. One key is used for all topics.

- With a key set, everything the extension sends is encrypted: type, message text and "I'm in" replies, including usernames. Everyone needs a version with encryption support and the same key.
- Unencrypted messages are still accepted, so machines and `mosquitto_pub` keep working. Tick **Only accept encrypted messages** to ignore them.
- Messages that can't be decrypted never show an alert or notification; they are only logged in the console of the extension's background page.
- Topic names, message sizes, timing and the broker login are not hidden. Anyone with the key can read and send messages, so generate a new key if it leaks.
- Encrypted messages older than 5 minutes and repeats are ignored, so a recorded message can't be sent again. The computers' clocks must therefore be right to within 5 minutes.
- The key is stored unencrypted in the browser, like the password, and left out of exports unless you choose to include it.

Messages are encrypted with AES-256-GCM (Web Crypto). The key is 32 random bytes in base64, the topic is the additional authenticated data, and `data` is the ciphertext followed by the 16-byte tag. The plaintext is the normal message plus `sentAt` (milliseconds since 1970):

```json
{"enc": "A256GCM", "iv": "<12 bytes, base64>", "data": "<base64>"}
```

## Pausing and silent rules

To pause, click the toolbar icon, pick a duration (15 minutes to 4 hours) and press **Pause**. Until then every incoming message is silent; **Resume** ends the pause early. A pause survives a browser restart. To make one topic silent permanently, tick **Silent** on its rule in the settings.

A silent message doesn't open the alert window, and its system notification makes no sound (Firefox can't mute notifications, so there the system's own settings decide). Clicking the notification still opens the alert, including the **I'm in** button. Silent messages use the notification even if **Show system notification** is off, so they stay visible.

The toolbar badge shows the connection state: empty = connected, `zZ` = connected but paused, `…` = connecting, `off` = offline, `!` = error, `?` = not configured.

## Broker requirements

The broker must expose MQTT over WebSockets. For Mosquitto:

```
listener 9001
protocol websockets
```

If the broker uses `wss://` with a self-signed certificate, the certificate must be trusted by the OS/browser, otherwise the connection silently fails. Open `https://<broker>:<port>` once in a tab to check.

## Notes

- Credentials are stored unencrypted in `chrome.storage.local`. Use a read-only broker account.
- Retained messages are ignored by default so old alarms don't re-trigger on every reconnect.
- A burst of messages reuses the single alert window; it shows the latest message. Hovering it pauses auto-close; `Esc` closes it.
- The MQTT keepalive is 20 s: Chrome keeps an MV3 service worker alive only while its WebSocket has traffic at least every 30 s. A 1-minute alarm reconnects if the worker was stopped anyway.
- Firefox runs the background as an event page that unloads after 30 s without extension API calls; WebSocket traffic doesn't count there. A `runtime.getPlatformInfo()` call every 20 s keeps it loaded.
- Firefox differences: notifications show no priority, and the alert window is positioned with `screen` instead of `system.display` (not available in Firefox).
- Firefox's default MV3 policy upgrades `ws://` to `wss://`; the manifest overrides it so plain `ws://` brokers on the LAN keep working.

## Third-party

`lib/mqtt.min.js` — [MQTT.js](https://github.com/mqttjs/MQTT.js) 5.16.0, MIT license. Bundled locally because MV3 extensions may not load remote code.
