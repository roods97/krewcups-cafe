// The Fulfillment surface's service worker (cafe-order-alerts/03, ADR-0047). It only handles Web
// Push and notification taps, so the board can be installed and raise Order alerts. No caching:
// the board is never offline (out of scope).
//
// A push carries one cafe notification (supabase/functions/_shared/cafeNotifications.ts):
// { kind, title, body, tag, sound, url, clear? }. The tag is one per Cafe + Event + kind, so a later
// push replaces the notification already shown; `sound: false` replaces it quietly. `clear: true`
// (cafe-order-alerts/04: none of the Event's Orders are left in Incoming) takes it off the device.
// `due_soon` is the Event's Due-soon reminder (cafe-order-alerts/05), under its own tag; any Order
// alert for the Event closes it (closeStaleReminder).

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

// A board on screen chimes instead (cafe-order-alerts/06). Each visible window is asked over a
// MessagePort and the notification is skipped only when a board answers `{ handled: true }`: it
// can chime now (src/lib/boardPush.ts; the message type is BOARD_PUSH_MESSAGE there). A window
// that doesn't answer in time, a locked-sound board or a setup screen still gets the notification.
const BOARD_PUSH_MESSAGE = 'board-push';
const BOARD_REPLY_TIMEOUT_MS = 1000;

// Safari/WebKit (every browser on iPad/iPhone) revokes a push subscription whose pushes show no
// notification, so there one always shows, board or not. Chromium and Firefox allow skipping it
// while a window of the site is visible.
function requiresVisibleNotification() {
  const userAgent = (self.navigator && self.navigator.userAgent) || '';
  return /AppleWebKit/.test(userAgent) && !/(Chrome|Chromium|Edg)\//.test(userAgent);
}

function askBoard(client, notification) {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    let timer;
    const finish = (handled) => {
      clearTimeout(timer);
      channel.port1.close();
      resolve(handled);
    };
    timer = setTimeout(() => finish(false), BOARD_REPLY_TIMEOUT_MS);
    channel.port1.onmessage = (event) => finish(Boolean(event.data && event.data.handled));
    try {
      client.postMessage({ type: BOARD_PUSH_MESSAGE, notification }, [channel.port2]);
    } catch {
      finish(false);
    }
  });
}

async function visibleBoards() {
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  return windows.filter(
    (client) => client.visibilityState === 'visible' && client.url.startsWith(self.registration.scope),
  );
}

// Any failure asking the windows means "not handled": the notification then shows.
async function boardHandles(data) {
  try {
    const answers = await Promise.all((await visibleBoards()).map((client) => askBoard(client, data)));
    return answers.some(Boolean);
  } catch {
    return false;
  }
}

// WebKit: the board only hears about the push (it refreshes early); nothing waits for it.
async function tellBoards(data) {
  try {
    (await visibleBoards()).forEach((client) => client.postMessage({ type: BOARD_PUSH_MESSAGE, notification: data }));
  } catch {
    // The notification shows regardless.
  }
}

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : '' };
  }
  const title = data.title || 'Krew Cups';
  const show = () =>
    self.registration.showNotification(title, {
      body: data.body || '',
      tag: data.tag || undefined,
      // Sounding again under the same tag needs renotify; a quiet update replaces without it.
      renotify: Boolean(data.tag) && data.sound !== false,
      silent: data.sound === false,
      icon: 'icon-192.png',
      // Android draws the badge from its alpha only, so it needs a transparent silhouette: the full
      // icon-192.png is opaque and shows as a plain white disc (notificationBadge.test.ts).
      badge: 'badge-96.png',
      data: { url: data.url || '.', kind: data.kind || null },
    });
  // A clear is never offered to the board: there's nothing to chime. A push that shows nothing is
  // only safe while a window of the site is visible (Chrome otherwise shows its own "updated in the
  // background" notice, Firefox spends push quota and in time drops the subscription, WebKit
  // revokes it), so the notification is just closed only then, and never on WebKit. Otherwise it
  // is replaced quietly with its title ("No Orders waiting · Club").
  const handle = async () => {
    if (data.clear) {
      if (!requiresVisibleNotification() && (await anyVisibleBoard())) await closeShown(data.tag);
      else await show();
      return;
    }
    if (requiresVisibleNotification()) {
      await Promise.all([show(), tellBoards(data)]);
      return;
    }
    if (!(await boardHandles(data))) {
      await show();
      return;
    }
    // Staff are looking at the board: an earlier notification's count would only be stale.
    await closeShown(data.tag);
  };
  // Alongside, never instead: every push above still shows its own notification or is handled by
  // the board, so closing the reminder never leaves a push that shows nothing.
  event.waitUntil(Promise.all([handle(), closeStaleReminder(data)]));
});

// cafe-order-alerts/05: an Order alert for an Event (a sounding one, a silent count update or a
// clear) takes that Event's Due-soon reminder off the device, so a reminder never outlives the
// count it was about. Its tag is the Order alert's with the kind swapped:
// order_alert:<cafe>:<event> -> due_soon:<cafe>:<event>.
async function closeStaleReminder(data) {
  try {
    if (data.kind !== 'order_alert' || typeof data.tag !== 'string' || !data.tag.startsWith('order_alert:')) return;
    await closeShown(`due_soon:${data.tag.slice('order_alert:'.length)}`);
  } catch {
    // Leaving the reminder up is harmless.
  }
}

// Failing to list the windows counts as none visible: the replacement then shows.
async function anyVisibleBoard() {
  try {
    return (await visibleBoards()).length > 0;
  } catch {
    return false;
  }
}

async function closeShown(tag) {
  if (!tag) return;
  try {
    const shown = await self.registration.getNotifications({ tag });
    shown.forEach((notification) => notification.close());
  } catch {
    // Leaving a stale notification is harmless.
  }
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL((event.notification.data && event.notification.data.url) || '.', self.registration.scope).href;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      // Bring an open window forward rather than opening a second one, and tell it to show the
      // board (it may be on Settings or the Service log). The message is OPEN_BOARD_MESSAGE in
      // src/lib/orderAlertDevice.ts; App.tsx listens for it.
      const open = windows.find((client) => client.url.startsWith(self.registration.scope));
      if (open) {
        open.postMessage({ type: 'open-board' });
        await open.focus();
        return;
      }
      await self.clients.openWindow(target);
    })(),
  );
});
