import Icon from '../primitives/Icon';
import { describeNodeStatus, type NodeOverlay } from './nodeStatus';

/**
 * Fixed node-header status slot. Uses icon + short text (never color alone) and keeps the
 * selected style independent from the execution state. Statuses without a current-round slot
 * are simply absent: `overlay` is undefined and nothing is rendered.
 */
export default function NodeStatusBadge({
  overlay,
  showRound = true,
}: {
  overlay?: NodeOverlay;
  showRound?: boolean;
}) {
  if (!overlay) return null;
  const description = describeNodeStatus(overlay);
  const detail = [
    description.label,
    overlay.round !== undefined ? '第 ' + overlay.round + ' 轮' : '',
    overlay.reason ?? '',
    overlay.fromLastRun ? '来自上次运行' : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <span
      className={'node-status is-' + description.tone}
      data-status={overlay.status}
      aria-label={detail}
      title={detail}
    >
      <Icon name={description.icon} size={12} />
      <span>{description.label}</span>
      {showRound && overlay.round !== undefined && <small>第 {overlay.round} 轮</small>}
    </span>
  );
}
