// Minimal in-memory mock of the chrome.* APIs the service worker uses.

export function makeChrome() {
  const store = {};
  const L = { message: [], alarm: [], installed: [], startup: [], notifClick: [] };
  const alarms = {};
  const notifications = [];
  const tabs = [];
  const runtimeMessages = [];
  const clone = (v) => (v === undefined ? v : structuredClone(v));

  const chrome = {
    storage: {
      local: {
        async get(keys) {
          if (keys === null || keys === undefined) return clone(store);
          const list = Array.isArray(keys) ? keys : [keys];
          return Object.fromEntries(list.filter((k) => k in store).map((k) => [k, clone(store[k])]));
        },
        async set(obj) { Object.assign(store, clone(obj)); }
      },
      onChanged: { addListener() {} }
    },
    alarms: {
      async create(name, info) { alarms[name] = { name, scheduledTime: info.when }; },
      async get(name) { return alarms[name]; },
      async clear(name) { const had = name in alarms; delete alarms[name]; return had; },
      onAlarm: { addListener: (f) => L.alarm.push(f) }
    },
    notifications: {
      async create(id, opts) { notifications.push({ id, ...opts }); return id; },
      clear() {},
      onClicked: { addListener: (f) => L.notifClick.push(f) }
    },
    action: {
      async setBadgeText(o) { chrome._badge = o.text; },
      async setBadgeBackgroundColor() {}
    },
    runtime: {
      onMessage: { addListener: (f) => L.message.push(f) },
      onInstalled: { addListener: (f) => L.installed.push(f) },
      onStartup: { addListener: (f) => L.startup.push(f) },
      async sendMessage(msg) { runtimeMessages.push(msg); },
      async getContexts() { return []; }
    },
    offscreen: { async createDocument() {} },
    sidePanel: { async setPanelBehavior() {}, async open() {} },
    tabs: { async create(o) { tabs.push(o); } },
    windows: { async getLastFocused() { return { id: 1 }; } },
    _badge: '',
    _store: store,
    _alarms: alarms,
    _notifications: notifications,
    _tabs: tabs,
    _runtimeMessages: runtimeMessages,
    _listeners: L
  };

  chrome.send = (msg) => new Promise((resolve) => {
    for (const l of L.message) l(msg, {}, resolve);
  });
  return chrome;
}

export async function waitFor(fn, { timeout = 3000, step = 10 } = {}) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, step));
  }
  throw new Error('waitFor timed out');
}
