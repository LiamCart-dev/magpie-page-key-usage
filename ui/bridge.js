(() => {
  const waiting = new Map();
  const themed = [];
  const watched = [];
  let next = 0;

  function call(method, params) {
    if (parent === window) return Promise.resolve(undefined);
    const id = ++next;
    return new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      parent.postMessage({ magpie: 1, id, method, params }, "*");
    });
  }

  function paint(theme) {
    if (!theme) return;
    const root = document.documentElement;
    root.dataset.theme = theme.dark ? "dark" : "light";
    root.style.colorScheme = theme.dark ? "dark" : "light only";
    if (theme.lang) root.lang = String(theme.lang).toLowerCase().startsWith("zh") ? "zh-CN" : "en";
    root.toggleAttribute("data-magpie-wall", !!theme.wall);
    for (const [name, value] of Object.entries(theme.tokens || {})) {
      if (typeof value === "string") root.style.setProperty(`--magpie-${name}`, value);
    }
  }

  addEventListener("message", (event) => {
    if (event.source !== parent) return;
    const message = event.data;
    if (!message || message.magpie !== 1) return;
    if (message.event === "theme") {
      api.theme = message.data;
      paint(message.data);
      for (const listener of themed) {
        try {
          listener(message.data);
        } catch {
          // one page listener cannot break the bridge
        }
      }
      return;
    }
    if (message.event === "visibility") {
      api.visible = !!message.data?.visible;
      for (const listener of watched) {
        try {
          listener(api.visible);
        } catch {
          // one page listener cannot break the bridge
        }
      }
      return;
    }
    const entry = waiting.get(message.id);
    if (!entry) return;
    waiting.delete(message.id);
    if (message.error) entry.reject(new Error(message.error));
    else entry.resolve(message.result);
  });

  const api = {
    theme: null,
    context: {},
    service: "",
    visible: true,
    onTheme(listener) {
      themed.push(listener);
    },
    onVisibility(listener) {
      watched.push(listener);
    },
    options: {
      get: () => call("options.get"),
      set: (options) => call("options.set", { options }),
    },
  };

  api.ready = call("hello")
    .then((hello = {}) => {
      const { context, service, visible, ...theme } = hello;
      api.theme = theme;
      api.context = context || {};
      api.service = "";
      if (service) {
        try {
          api.service = new URL(service, location.href).href;
        } catch {
          api.service = "";
        }
      }
      if (visible === false) api.visible = false;
      paint(theme);
      return theme;
    })
    .catch(() => null);

  window.magpie = api;
})();
