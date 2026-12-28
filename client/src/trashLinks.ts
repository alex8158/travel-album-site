// Plain-language texts for the dedup relation of a trashed photo (trash-zone 需求 2).
import type { TrashedItem, TrashKeeper } from './pages/GalleryPage';

const STAGE: Record<string, string> = {
  local_dedup: '本地重复检查',
  global_similarity: '全相册相似检查',
  scene_dedup: 'AI 同场景检查',
  scene_seam: 'AI 同场景检查（跨批次复查）',
  survivor_dedup: '精选前相似检查',
  highlight_similar_group: '精选时的相似组',
  hybrid_dedup: '旧版重复检查',
  quality_selector: '旧版重复检查',
  smart_curation: '旧版智能筛选',
  ai_final_dedup: '旧版 AI 终审',
};
export const formatStage = (stage: string | null | undefined) => (stage ? STAGE[stage] ?? stage : '');

const fileNote = (k: TrashKeeper | null | undefined) =>
  k?.fileStatus === 'missing' ? '（这张照片的文件已缺失）' : k?.fileStatus === 'unavailable' ? '（这张照片的文件暂时无法读取）' : '';

/** The one-line explanation shown under a trashed photo; null when the reason is not a dedup reason. */
export function describeLink(item: TrashedItem): { text: string; tone: 'ok' | 'warn' | 'unknown' } | null {
  const l = item.link;
  if (!l || l.state === 'not_applicable') return null;
  const d = l.direct?.originalFilename;
  switch (l.state) {
    case 'ok':
      return l.final && l.direct && l.final.id !== l.direct.id
        ? { text: `保留的是 ${l.final.originalFilename}（当时对应 ${d}，它后来也被移走）${fileNote(l.final)}`, tone: l.final.fileStatus && l.final.fileStatus !== 'ok' ? 'warn' : 'ok' }
        : { text: `保留的是 ${l.final?.originalFilename}${fileNote(l.final)}`, tone: l.final?.fileStatus && l.final.fileStatus !== 'ok' ? 'warn' : 'ok' };
    case 'none': return { text: '历史数据：当时没有记录保留的是哪一张', tone: 'unknown' };
    case 'unknown': return { text: '这次处理没有说明保留的是哪一张，无法确定', tone: 'unknown' };
    case 'keeper_manually_removed': return { text: `当时保留的 ${d} 已被你移到待删除区`, tone: 'warn' };
    case 'keeper_trashed': return { text: `当时保留的 ${d} 后来也被自动移走了`, tone: 'warn' };
    case 'keeper_deleted': return { text: '当时保留的照片已被永久删除', tone: 'warn' };
    case 'unresolved': return { text: '对应关系无法确定', tone: 'unknown' };
    default: return null;
  }
}

/** The photo to compare with: the final kept photo, else the one the step named (when it still exists). */
export function comparePartner(item: TrashedItem, which: 'final' | 'direct'): TrashKeeper | null {
  const l = item.link;
  if (!l) return null;
  if (which === 'direct') return l.direct && l.direct.status !== 'deleted' ? l.direct : null;
  return l.final ?? (l.direct && l.direct.status !== 'deleted' ? l.direct : null);
}
