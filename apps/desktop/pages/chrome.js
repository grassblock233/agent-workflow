(() => {
  const bridge = window.weave;
  let maximizeButton = null;
  let maximized = false;

  function normalizeAccent(value) {
    return value === 'green' || value === 'blue' || value === 'purple' ? value : 'gray';
  }

  // 与 lib/appearance 的 applyDesktopAppearance 同输入输出：theme 是主进程生效的配色，
  // 写入根元素 `.dark`；accent 只决定强调色令牌。同步执行，供首帧在样式前应用。
  function applyAppearance(state) {
    if (!state) return;
    const root = document.documentElement;
    if (state.theme === 'light' || state.theme === 'dark') {
      root.classList.toggle('dark', state.theme === 'dark');
    }
    root.dataset.accent = normalizeAccent(state.accent);
  }

  function syncMaximize(next) {
    maximized = Boolean(next);
    if (!maximizeButton) {
      maximizeButton = document.querySelector('[data-window-action="toggleMaximize"]');
    }
    if (!maximizeButton) return;
    const label = maximized ? '还原' : '最大化';
    maximizeButton.setAttribute('aria-label', label);
    maximizeButton.title = label;
    maximizeButton.textContent = maximized ? '❐' : '□';
  }

  function syncState(state) {
    if (!state) return;
    syncMaximize(state.maximized);
    applyAppearance(state);
  }

  // 预加载同步取得的初始外观：在样式与首帧绘制前写入根元素，避免明暗闪烁。
  applyAppearance(bridge && bridge.initialAppearance);

  function wireControls() {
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
          if (result && result.ok && result.value) syncState(result.value);
        } catch {
          // 窗口控制失败时保留页面状态，用户可再次操作。
        }
      });
    }
    // 页面解析前收到的窗口状态也要反映到按钮文字与可访问名称。
    syncMaximize(maximized);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wireControls, { once: true });
  } else {
    wireControls();
  }

  if (bridge && typeof bridge.windowState === 'function') {
    bridge
      .windowState()
      .then((result) => {
        if (result && result.ok && result.value) syncState(result.value);
      })
      .catch(() => undefined);
  }
  if (bridge && typeof bridge.onWindowState === 'function') {
    try {
      bridge.onWindowState((state) => syncState(state));
    } catch {
      // 状态订阅不可用时仍保留静态窗口按钮与首屏外观。
    }
  }
})();
