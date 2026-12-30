// Side-by-side comparison of a trashed photo and the photo kept instead (trash-zone 需求 2).
// Both images share one zoom / pan state, so the same part of both photos is in view.
// Desktop: wheel zoom, drag to pan, double click to toggle zoom. Mobile: pinch and drag.
// Without a partner photo it is a single large view of the trashed photo.
import { useCallback, useEffect, useRef, useState, type PointerEvent as RPointerEvent, type WheelEvent as RWheelEvent } from 'react';
import AuthorizedImage from './AuthorizedImage';
import type { TrashedItem, TrashKeeper } from '../pages/GalleryPage';
import { comparePartner, describeLink, formatStage, partnerLabel } from '../trashLinks';
import { formatTrashedReason } from '../trashReasons';

export interface TrashCompareViewerProps {
  item: TrashedItem;
  onClose: () => void;
  onRestore: (mediaId: string) => void | Promise<void>;
  /** the photo is no longer in the trash (restored or deleted meanwhile): the view is out of date */
  gone?: boolean;
}

const MIN = 1;
const MAX = 8;
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));

function useNarrow(): boolean {
  const q = '(max-width: 767px)';
  const get = () => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(q).matches : false);
  const [narrow, setNarrow] = useState(get);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const m = window.matchMedia(q);
    const on = () => setNarrow(m.matches);
    m.addEventListener?.('change', on);
    return () => m.removeEventListener?.('change', on);
  }, []);
  return narrow;
}

const fileText = (s?: string) => (s === 'missing' ? '文件已缺失' : s === 'unavailable' ? '文件暂时无法读取' : null);

export default function TrashCompareViewer({ item, onClose, onRestore, gone = false }: TrashCompareViewerProps) {
  const narrow = useNarrow();
  const hasChain = !!(item.link?.final && item.link?.direct && item.link.final.id !== item.link.direct.id);
  const [which, setWhich] = useState<'final' | 'direct'>('final');
  const partner = comparePartner(item, which);
  const [view, setView] = useState({ scale: 1, x: 0, y: 0 }); // x / y: pan in pane pixels at scale 1
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ dist: number; scale: number } | null>(null);
  const [busy, setBusy] = useState(false);

  const zoom = useCallback((factor: number) => setView((v) => {
    const scale = clamp(v.scale * factor, MIN, MAX);
    return scale === 1 ? { scale, x: 0, y: 0 } : { ...v, scale };
  }), []);
  const reset = useCallback(() => setView({ scale: 1, x: 0, y: 0 }), []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === '+' || e.key === '=') zoom(1.25);
      else if (e.key === '-') zoom(0.8);
      else if (e.key === '0') reset();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, zoom, reset]);

  const onWheel = (e: RWheelEvent) => { e.preventDefault(); zoom(e.deltaY < 0 ? 1.15 : 1 / 1.15); };
  const onPointerDown = (e: RPointerEvent) => {
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      pinch.current = { dist: Math.hypot(a.x - b.x, a.y - b.y), scale: view.scale };
    }
  };
  const onPointerMove = (e: RPointerEvent) => {
    const prev = pointers.current.get(e.pointerId);
    if (!prev) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2 && pinch.current) {
      const [a, b] = [...pointers.current.values()];
      const scale = clamp(pinch.current.scale * (Math.hypot(a.x - b.x, a.y - b.y) / Math.max(1, pinch.current.dist)), MIN, MAX);
      setView((v) => (scale === 1 ? { scale, x: 0, y: 0 } : { ...v, scale }));
    } else if (pointers.current.size === 1 && view.scale > 1) {
      setView((v) => ({ ...v, x: v.x + (e.clientX - prev.x) / v.scale, y: v.y + (e.clientY - prev.y) / v.scale }));
    }
  };
  const onPointerUp = (e: RPointerEvent) => {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) pinch.current = null;
  };

  const pane = (who: 'removed' | 'kept', p: { id: string; originalFilename: string; originalUrl?: string; thumbnailUrl: string; fileStatus?: string }, label: string) => (
    <figure data-testid={`compare-pane-${who}`} style={{ flex: narrow ? 'none' : 1, minWidth: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: '6px' }}>
      <figcaption style={{ fontSize: '0.85rem', color: '#fff', display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'baseline' }}>
        <strong style={{ color: who === 'removed' ? '#ffb4a8' : '#b7f5c4' }}>{label}</strong>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.originalFilename}</span>
        {fileText(p.fileStatus) && <span data-testid={`compare-file-${who}`} style={{ color: '#ffcc80' }}>⚠ {fileText(p.fileStatus)}</span>}
      </figcaption>
      <div
        data-testid={`compare-stage-${who}`}
        onWheel={onWheel}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onDoubleClick={() => (view.scale > 1 ? reset() : zoom(3))}
        style={{ position: 'relative', overflow: 'hidden', background: '#111', borderRadius: '6px', flex: narrow ? 'none' : 1, height: narrow ? '32vh' : undefined, minHeight: narrow ? undefined : '60vh', touchAction: 'none', cursor: view.scale > 1 ? 'grab' : 'zoom-in' }}
      >
        <AuthorizedImage
          src={p.originalUrl ?? p.thumbnailUrl}
          alt={p.originalFilename}
          draggable={false}
          style={{
            position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain',
            transform: `scale(${view.scale}) translate(${view.x}px, ${view.y}px)`, transformOrigin: 'center center', userSelect: 'none',
          }}
        />
      </div>
    </figure>
  );

  const desc = describeLink(item);
  const restore = async () => { setBusy(true); try { await onRestore(item.id); } finally { setBusy(false); } };
  return (
    <div role="dialog" aria-modal="true" aria-label="对比照片" data-testid="trash-compare" style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(0,0,0,0.96)', display: 'flex', flexDirection: 'column', overflowY: 'auto', padding: narrow ? '8px' : '16px', gap: '8px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', color: '#fff' }}>
        <span style={{ fontSize: '0.85rem', flex: 1, minWidth: '200px' }}>
          原因：{formatTrashedReason(item.trashedReason)}
          {item.link?.stage ? ` · ${formatStage(item.link.stage)}` : ''}
          {desc ? ` · ${desc.text}` : ''}
        </span>
        {hasChain && (
          <span role="group" aria-label="对比对象" style={{ display: 'flex', gap: '4px' }}>
            <button data-testid="compare-final" aria-pressed={which === 'final'} onClick={() => setWhich('final')} style={btn(which === 'final')}>现在保留的</button>
            <button data-testid="compare-direct" aria-pressed={which === 'direct'} onClick={() => setWhich('direct')} style={btn(which === 'direct')}>当时对应的</button>
          </span>
        )}
        <button aria-label="缩小" onClick={() => zoom(0.8)} style={btn(false)}>−</button>
        <span data-testid="compare-zoom" style={{ minWidth: '44px', textAlign: 'center', fontSize: '0.85rem' }}>{Math.round(view.scale * 100)}%</span>
        <button aria-label="放大" onClick={() => zoom(1.25)} style={btn(false)}>＋</button>
        <button aria-label="复位" onClick={reset} style={btn(false)}>1:1</button>
        <button data-testid="compare-close" aria-label="关闭" onClick={onClose} style={btn(false)}>✕</button>
      </div>
      <div style={{ display: 'flex', flexDirection: narrow ? 'column' : 'row', gap: '8px', flex: narrow ? 'none' : 1, minHeight: 0 }}>
        {pane('removed', item, '已移走')}
        {partner
          ? pane('kept', partner, which === 'direct' && hasChain ? '当时对应' : partnerLabel(item))
          : <div data-testid="compare-no-partner" style={{ flex: narrow ? 0 : 1, color: '#ddd', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '12px', textAlign: 'center', fontSize: '0.9rem' }}>{desc?.text ?? '这张照片不是因为重复被移走的，没有对应的保留照片。'}</div>}
      </div>
      {gone && (
        <div role="alert" data-testid="compare-gone" style={{ background: '#fff3e0', color: '#8a3b00', padding: '6px 10px', borderRadius: '4px', fontSize: '0.85rem', textAlign: 'center' }}>
          这张照片已不在待删除区（可能已被恢复或删除），这里显示的是打开时的信息。
        </div>
      )}
      <div style={{ display: 'flex', gap: '8px', justifyContent: 'center', flexWrap: 'wrap' }}>
        <button data-testid="compare-restore" disabled={busy || gone} onClick={restore} style={{ ...btn(true), padding: '8px 20px', fontSize: '0.95rem' }}>恢复这张（并标记为重视）</button>
        <button onClick={onClose} style={{ ...btn(false), padding: '8px 20px' }}>保持移走</button>
      </div>
      <p style={{ color: '#aaa', fontSize: '0.75rem', margin: 0, textAlign: 'center' }}>
        两张图同步缩放：{narrow ? '双指缩放、单指拖动' : '滚轮缩放、拖动查看细节、双击放大'}。构图不同时，同一位置不一定是同一物体。
      </p>
    </div>
  );
}

function btn(active: boolean) {
  return { background: active ? '#4a90d9' : 'rgba(255,255,255,0.12)', color: '#fff', border: '1px solid rgba(255,255,255,0.3)', borderRadius: '4px', padding: '4px 10px', cursor: 'pointer', minHeight: '32px' } as const;
}

export type { TrashKeeper };
