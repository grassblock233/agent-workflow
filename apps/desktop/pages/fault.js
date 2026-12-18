(() => {
  const params = new URLSearchParams(location.search);
  const setText = (id, value) => {
    const element = document.getElementById(id);
    if (element) element.textContent = value || '—';
  };
  setText('stage', params.get('stage'));
  setText('code', params.get('code'));
  setText('diagnostic', params.get('diagnosticId'));
  setText('log-directory', params.get('logDirectory'));

  const status = document.getElementById('status');
  const bridge = window.weave;
  const actions = { retry: 'retry', showLogs: 'showLogs', quit: 'quit' };
  const available = bridge && typeof bridge.faultAction === 'function';
  if (!available && status) status.textContent = '桌面桥接不可用，请查看日志目录。';

  for (const [id, action] of Object.entries(actions)) {
    const button = document.getElementById(id);
    if (!button) continue;
    if (!available) {
      button.disabled = true;
      continue;
    }
    button.addEventListener('click', async () => {
      button.disabled = true;
      if (status) {
        status.textContent =
          action === 'retry' ? '正在重试…' : action === 'showLogs' ? '正在打开日志目录…' : '正在退出…';
      }
      try {
        const result = await bridge.faultAction(action);
        if (!result || result.ok !== true) {
          if (status) status.textContent = '操作未完成，请重试。';
        }
      } catch {
        if (status) status.textContent = '操作未完成，请重试。';
      } finally {
        if (action !== 'quit') button.disabled = false;
      }
    });
  }
})();
