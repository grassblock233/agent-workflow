(() => {
  const bridge = window.weave;
  let maximizeButton = null;

  function syncMaximize(maximized) {
    if (!maximizeButton) maximizeButton = document.querySelector('[data-window-action="toggleMaximize"]');
    if (!maximizeButton) return;
    const label = maximized ? '还原' : '最大化';
    maximizeButton.setAttribute('aria-label', label);
    maximizeButton.title = label;
    maximizeButton.textContent = maximized ? '❐' : '□';
  }

  function syncTheme({ theme, accent }) {
    document.documentElement.dataset.accent = accent;
    if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
  }

  const buttons = [...document.querySelectorAll('[data-window-action]')];
  for (const button of buttons) {
    const action = button.getAttribute('data-window-action');
    if (!action) continue;
    if (!bridge || typeof bridge.windowAction !== 'function') {
      button.disabled = true;
      continue;
    }
    button.addEventListener('click', async () => {
      try {
        const result = await bridge.windowAction(action);
        if (result && result.ok && result.value) {
          syncMaximize(Boolean(result.value.maximized));
          syncTheme(result.value);
        }
      } catch {
        // 窗口控制失败时保留页面状态，用户可再次操作。
      }
    });
  }

  if (bridge && typeof bridge.windowState === 'function') {
    bridge
      .windowState()
      .then((result) => {
        if (result && result.ok && result.value) {
          syncMaximize(Boolean(result.value.maximized));
          syncTheme(result.value);
        }
      })
      .catch(() => undefined);
  }
  if (bridge && typeof bridge.onWindowState === 'function') {
    try {
      bridge.onWindowState((state) => {
        if (state) {
          syncMaximize(Boolean(state.maximized));
          syncTheme(state);
        }
      });
    } catch {
      // 状态订阅不可用时仍保留静态窗口按钮。
    }
  }
})();
