import Icon from '../primitives/Icon';
import ThemePicker from '../theme/ThemePicker';

const layoutKeys = [
  'weave.studio.sidebar',
  'weave.studio.card',
  'weave.studio.cardTab',
  'weave.studio.cardLocked',
  'weave.studio.bottom',
  'weave.studio.bottomTab',
  'weave.studio.bottomHeight',
  '--studio-side-width',
  '--studio-card-width',
];

export default function GlobalSettings() {
  function resetLayout() {
    if (
      !confirm(
        '恢复默认工作台布局？侧栏折叠/宽度、卡片与底部面板的偏好会被清除，当前未保存的工作流草稿不会丢失，页面将刷新。',
      )
    )
      return;
    for (const key of layoutKeys) {
      try {
        localStorage.removeItem(key);
      } catch {
        // Layout still falls back to defaults when storage is unavailable.
      }
    }
    location.reload();
  }

  return (
    <div className="lib-page">
      <header className="lib-head">
        <div>
          <p className="lib-eyebrow">全局</p>
          <h1>全局设置</h1>
          <p>外观主题与本机数据位置说明。这里不会显示任何凭据内容。</p>
        </div>
      </header>
      <section className="lib-card">
        <header className="lib-card-head">
          <div>
            <h2>外观主题</h2>
            <p>可选择跟随系统、浅色或深色；选择保存在本机浏览器。</p>
          </div>
        </header>
        <div className="lib-theme-row">
          <ThemePicker />
        </div>
      </section>
      <section className="lib-card">
        <header className="lib-card-head">
          <div>
            <h2>本机数据与工程数据</h2>
            <p>本机服务与工程目录各自保存不同状态，复制工程目录不会带走本机凭据。</p>
          </div>
        </header>
        <div className="lib-info-grid">
          <article>
            <h3>
              <Icon name="cpu" size={15} /> 保存在本机
            </h3>
            <ul>
              <li>供应商、模型配置与凭据：凭据只保存在本机服务，不写入工程目录，也不在页面回显。</li>
              <li>
                最近工程列表：只记录工程 ID、路径、名称、最近打开时间与模板来源；移除最近记录不会删除目录。
              </li>
              <li>实时运行、审批、交互回答与目录授权：由本机服务维护，工程迁移后需要重新确认授权。</li>
              <li>界面布局偏好与外观主题：保存在本机浏览器。</li>
            </ul>
          </article>
          <article>
            <h3>
              <Icon name="folder-fill" size={15} /> 保存在工程目录的 .weave/
            </h3>
            <ul>
              <li>工程清单 project.json：名称、模板来源、默认模型与交接表。</li>
              <li>当前工作流，以及角色、模块、上下文池的版本历史。</li>
              <li>运行记录镜像：运行摘要、快照与可核对报告，便于随目录复制与迁移。</li>
              <li>导出规格与其他工程内文件；.weave/ 之外的业务文件不随工程迁移改动。</li>
            </ul>
          </article>
        </div>
      </section>
      <section className="lib-card">
        <header className="lib-card-head">
          <div>
            <h2>工作台布局</h2>
            <p>侧栏折叠/宽度、右侧卡片与底部面板的开合等偏好保存在本机；可在此恢复默认。</p>
          </div>
          <button type="button" className="proj-btn" onClick={resetLayout}>
            <Icon name="arrow-counterclockwise" size={14} /> 恢复默认布局
          </button>
        </header>
        <p className="proj-hint">
          侧栏可在“仅图标 / 图标 + 文字”之间切换并拖动分隔条调宽；右侧卡片可锁定当前页；底部面板可拖动改高。
        </p>
      </section>
    </div>
  );
}
