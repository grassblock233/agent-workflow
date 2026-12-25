import { useRef, useState, type RefObject, type ReactNode } from 'react';
import Icon, { type IconName } from '../primitives/Icon';
import PanelResize from '../layout/PanelResize';

export type DirectoryItem = {
  title: string;
  type?: string;
  keywords?: string;
  group: string;
  index?: number;
  add: () => void;
};

function normalizeSearch(value: string) {
  return value.normalize('NFKC').toLowerCase();
}

export function NodeDirectory({
  items,
  disabled,
  folded,
  onToggle,
  dragType,
}: {
  items: DirectoryItem[];
  disabled: boolean;
  folded: string[];
  onToggle: (label: string) => void;
  dragType?: string;
}) {
  const [query, setQuery] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const search = normalizeSearch(query).trim();
  const terms = search ? search.split(/\s+/) : [];
  const grouped = new Map<string, number[]>();
  items.forEach(({ group, title, type, keywords }, index) => {
    if (terms.length) {
      const fields = normalizeSearch([group, title, type, keywords].join(' '));
      if (!terms.every((term) => fields.includes(term))) return;
    }
    if (!grouped.has(group)) grouped.set(group, []);
    grouped.get(group)!.push(index);
  });
  const groups = [...grouped];
  return (
    <div className="stack studio-card-stack">
      <div>
        <h3>{disabled ? '节点目录（只读）' : '添加节点'}</h3>
        <label className="proj-search">
          <Icon name="search" size={14} />
          <input
            type="search"
            aria-label="搜索节点"
            ref={input}
            placeholder="搜索节点或分类，空格分词"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
      </div>
      {groups.length === 0 && (
        <p className="proj-hint" role="status">
          未找到匹配的节点
          {search && (
            <button
              className="proj-btn"
              type="button"
              onClick={() => {
                setQuery('');
                input.current?.focus();
              }}
            >
              清空搜索
            </button>
          )}
        </p>
      )}
      {groups.map(([label, indices]) => {
        const expanded = !!search || !folded.includes(label);
        return (
          <section key={label} className="studio-node-group">
            <h4>
              <button
                type="button"
                disabled={!!search}
                aria-expanded={expanded}
                onClick={() => onToggle(label)}
              >
                {!search && <Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={12} />}
                {label}
                <span className="studio-count">{indices.length}</span>
              </button>
            </h4>
            {expanded && (
              <div className="studio-node-list">
                {indices.map((index) => (
                  <button
                    key={index}
                    type="button"
                    className="studio-node-item"
                    draggable={!!dragType && !disabled}
                    disabled={disabled}
                    onDragStart={(event) => {
                      if (disabled || !dragType) {
                        event.preventDefault();
                        return;
                      }
                      event.dataTransfer.setData(dragType, String(items[index].index ?? index));
                    }}
                    onClick={() => {
                      if (!disabled) items[index].add();
                    }}
                  >
                    {items[index].title}
                    {items[index].type && <small>{items[index].type}</small>}
                  </button>
                ))}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}

export function CardPanel<T extends string>({
  id,
  label,
  teamView,
  tabs,
  activeTab,
  collapsed,
  panelRef,
  onTab,
  onCollapse,
  children,
}: {
  id: string;
  label: string;
  teamView?: boolean;
  tabs: readonly { id: T; title: string; label: string; icon: IconName }[];
  activeTab: T;
  collapsed: boolean;
  panelRef: RefObject<HTMLElement | null>;
  onTab: (tab: T) => void;
  onCollapse: () => void;
  children: ReactNode;
}) {
  return (
    <aside
      data-collapsed={collapsed}
      inert={collapsed}
      className="studio-card"
      data-team={teamView}
      data-tab={activeTab}
      id={id}
      aria-label={label}
      ref={panelRef}
    >
      <PanelResize
        panel={panelRef}
        side="left"
        className="left-resize"
        label="调整卡片宽度"
        controls={id}
        widthProperty="--studio-card-width"
        minWidth={260}
        maxWidth={920}
      />
      <header className="studio-card-head">
        <div className="studio-card-tabs" role="tablist" aria-label="卡片页签">
          {tabs.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-label={item.label}
              aria-selected={activeTab === item.id}
              id={id + '-tab-' + item.id}
              aria-controls={id + '-body'}
              className={activeTab === item.id ? 'is-active' : ''}
              title={item.title}
              onClick={() => onTab(item.id)}
            >
              <Icon name={item.icon} size={14} />
              <span>{item.label}</span>
            </button>
          ))}
        </div>
        <div className="studio-card-tools">
          <button
            type="button"
            className="studio-icon-btn"
            aria-label="收起卡片"
            title="收起卡片"
            onClick={onCollapse}
          >
            <Icon name="chevron-right" size={14} />
          </button>
        </div>
      </header>
      <div
        className="studio-card-body"
        id={id + '-body'}
        role="tabpanel"
        aria-labelledby={id + '-tab-' + activeTab}
      >
        {children}
      </div>
    </aside>
  );
}
