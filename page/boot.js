(async () => {
  const DEFAULT_PORT = 3496;
  const words = {
    zh: {
      title: "Key 用量分析",
      connecting: "正在连接本地用量服务…",
      failed: (target) => `本地用量服务未响应（${target}）。请确认插件已启用。`,
      retry: "重试连接",
    },
    en: {
      title: "Key Usage",
      connecting: "Connecting to the local usage service…",
      failed: (target) => `The local usage service did not answer (${target}). Check that the plugin is enabled.`,
      retry: "Retry",
    },
  };

  let theme = "light";
  let lang = "zh";
  let port = DEFAULT_PORT;
  let service = "";

  function followLanguage(value) {
    lang = String(value || "").toLowerCase().startsWith("zh") ? "zh" : "en";
    const text = words[lang];
    document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
    document.title = text.title;
    document.getElementById("title").textContent = text.title;
    document.getElementById("said").textContent = text.connecting;
    document.getElementById("retry").textContent = text.retry;
  }

  try {
    const current = await window.magpie?.ready;
    if (current) {
      if (typeof current.dark === "boolean") theme = current.dark ? "dark" : "light";
      followLanguage(current.lang || lang);
    }
  } catch {
    followLanguage(lang);
  }

  try {
    const options = await window.magpie?.options?.get?.();
    const value = Number(options?.port);
    if (Number.isInteger(value) && value > 0 && value < 65536) port = value;
  } catch {
    port = DEFAULT_PORT;
  }

  try {
    const value = window.magpie?.service;
    if (typeof value === "string" && value) service = value;
  } catch {
    service = "";
  }

  const target = service || `http://localhost:${port}/`;
  const url = new URL(target, location.href);
  url.searchParams.set("theme", theme);
  url.searchParams.set("lang", lang);

  const timer = setTimeout(() => {
    const waiting = document.getElementById("waiting");
    waiting.dataset.state = "error";
    document.getElementById("said").textContent = words[lang].failed(url.host || url.pathname);
    document.getElementById("retry").hidden = false;
  }, 5000);

  document.getElementById("retry").addEventListener("click", () => {
    clearTimeout(timer);
    location.reload();
  });

  location.replace(url.href);
})();
