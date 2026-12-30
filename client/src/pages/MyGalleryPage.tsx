import { useState, useEffect, useRef, useCallback, useMemo, FormEvent } from 'react';
import { formatTrashedReason } from '../trashReasons';
import { comparePartner, describeLink, formatStage, partnerLabel } from '../trashLinks';
import TrashCompareViewer from '../components/TrashCompareViewer';
import { useParams, Link } from 'react-router-dom';
import Lightbox from '../components/Lightbox';
import ImageEditor from '../components/ImageEditor';
import VideoPlayer from '../components/VideoPlayer';
import ClipEditor from '../components/ClipEditor';
import CompilationPreview from '../components/CompilationPreview';
import SegmentAdjuster from '../components/SegmentAdjuster';
import AudioPicker from '../components/AudioPicker';
import AudioLibraryPanel from '../components/AudioLibraryPanel';
import SlideshowDialog from '../components/SlideshowDialog';
import FileUploader from '../components/FileUploader';
import VideoUploader from '../components/VideoUploader';
import ProcessTrigger from '../components/ProcessTrigger';
import type { ProcessResult } from '../components/ProcessTrigger';
import ProcessingLog from '../components/ProcessingLog';
import HighlightBadge from '../components/HighlightBadge';
import SimilarGroupPanel from '../components/SimilarGroupPanel';
import PhotoPicker from '../components/PhotoPicker';
import AuthorizedVideo from '../components/AuthorizedVideo';
import AuthorizedImage from '../components/AuthorizedImage';
import { useAuth, authFetch } from '../contexts/AuthContext';
import {
  updateCategory,
  triggerHighlightEvaluation,
  getHighlights,
  getSimilarGroups,
  getMyTierPhotos,
  removeFromTier,
  addToTier,
  regenerateTierSlideshow,
  HighlightsApiError,
} from '../api';
import type { HighlightPhoto, SimilarGroup, HighlightEvaluation, TierPhotoItem } from '../api';
import type {
  GalleryData,
  TrashedItem,
  AppendMode,
} from './GalleryPage';

type FilterMode = 'all' | 'highlights' | 'similar-groups' | 'tier';

type CategoryTab = 'all' | 'landscape' | 'animal' | 'people' | 'other' | 'unclassified';
type VideoTab = 'original' | 'compiled';

const CATEGORY_LABELS: Record<CategoryTab, string> = {
  all: '全部',
  landscape: '风景',
  animal: '动物',
  people: '人物',
  other: '其他',
  unclassified: '未分类',
};
const CATEGORY_TABS: CategoryTab[] = ['all', 'landscape', 'animal', 'people', 'other', 'unclassified'];
/** Stored category → tab; no value or an unknown value means not classified. */
function categoryTabOf(cat: string | null | undefined): CategoryTab {
  return cat === 'landscape' || cat === 'animal' || cat === 'people' || cat === 'other' ? cat : 'unclassified';
}


interface GroupMemberImage {
  id: string;
  originalFilename: string;
  thumbnailUrl: string;
}

export default function MyGalleryPage() {
  const { id } = useParams<{ id: string }>();
  const { user, isLoggedIn } = useAuth();
  const [data, setData] = useState<GalleryData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [forbidden, setForbidden] = useState(false);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [selectedVideoId, setSelectedVideoId] = useState<string | null>(null);
  const [editingMediaId, setEditingMediaId] = useState<string | null>(null);
  const [clipEditorVideoId, setClipEditorVideoId] = useState<string | null>(null);
  // Bumped when a merge is published (G-28 "设为展示版本"): the thumbnail URL stays the same, so a query suffix makes
  // the card load the new compiled-derived thumbnail.
  const [thumbRevision, setThumbRevision] = useState<Record<string, number>>({});
  const videoThumbSrc = (v: { id: string; thumbnailUrl?: string | null }): string =>
    thumbRevision[v.id] ? `${v.thumbnailUrl}?rev=${thumbRevision[v.id]}` : (v.thumbnailUrl ?? '');

  // Compilation preview state
  const [showSegmentAdjuster, setShowSegmentAdjuster] = useState(false);
  const [videoHasSegments, setVideoHasSegments] = useState(false);
  const [videoIsCompiling, setVideoIsCompiling] = useState(false);

  // Append media state
  const [appendMode, setAppendMode] = useState<AppendMode>('idle');
  const [showAppend, setShowAppend] = useState(false);
  const appendTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [appendUploadCount, setAppendUploadCount] = useState(0);
  const [appendProcessResult, setAppendProcessResult] = useState<ProcessResult | null>(null);
  const [showAppendProcessingLog, setShowAppendProcessingLog] = useState(false);

  // Edit trip info state
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [editTitle, setEditTitle] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editSaving, setEditSaving] = useState(false);
  const [editError, setEditError] = useState('');

  // Cover image picker state
  const [coverPickerOpen, setCoverPickerOpen] = useState(false);
  const [coverSaving, setCoverSaving] = useState(false);

  // Default image picker state
  const [defaultPickerGroupId, setDefaultPickerGroupId] = useState<string | null>(null);
  const [defaultPickerImages, setDefaultPickerImages] = useState<GroupMemberImage[]>([]);
  const [defaultSaving, setDefaultSaving] = useState(false);

  // Trash zone state
  const [trashedItems, setTrashedItems] = useState<TrashedItem[]>([]);
  // Restore protection ("我比较重视", trash-zone 需求 1): result line for restore / cancel
  // trash-zone 需求 2: the trashed photo open in the comparison view
  const [compareItem, setCompareItem] = useState<TrashedItem | null>(null);
  const [compareGone, setCompareGone] = useState(false);
  // the comparison always shows the latest relation: reload the trash list when it opens and
  // follow the list while it is open (a kept photo may be restored or deleted meanwhile)
  const openCompare = (item: TrashedItem) => { setCompareGone(false); setCompareItem(item); void fetchTrash(); };
  useEffect(() => {
    if (!compareItem) return;
    const fresh = trashedItems.find((t) => t.id === compareItem.id);
    if (!fresh) setCompareGone(true);
    else if (fresh !== compareItem) setCompareItem(fresh);
  }, [trashedItems]); // eslint-disable-line react-hooks/exhaustive-deps
  const [keepNotice, setKeepNotice] = useState<{ kind: 'ok' | 'warning' | 'error'; text: string } | null>(null);

  // Multi-select mode state
  const [multiSelectMode, setMultiSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [batchDeleting, setBatchDeleting] = useState(false);

  // Slideshow video generation state
  const [showSlideshowDialog, setShowSlideshowDialog] = useState(false);
  const [slideshowGenerating, setSlideshowGenerating] = useState(false);

  // Category filter state
  const [activeCategory, setActiveCategory] = useState<CategoryTab>('all');

  // Audio library panel state
  const [showAudioLibrary, setShowAudioLibrary] = useState(false);

  // Audio version counter for cache-busting video reload after audio apply/remove
  const [audioVersion, setAudioVersion] = useState(0);

  // Video tab state
  const [activeVideoTab, setActiveVideoTab] = useState<VideoTab>('original');

  // Category picker state (single image)
  const [categoryPickerMediaId, setCategoryPickerMediaId] = useState<string | null>(null);
  // Batch category picker state
  const [batchCategoryPickerOpen, setBatchCategoryPickerOpen] = useState(false);
  const [batchCategoryChanging, setBatchCategoryChanging] = useState(false);

  // --- AI Photo Highlights state ---
  const [highlights, setHighlights] = useState<HighlightPhoto[]>([]);
  const [similarGroups, setSimilarGroups] = useState<SimilarGroup[]>([]);
  const [isEvaluating, setIsEvaluating] = useState(false);
  // Note: the backend trigger endpoint returns a single summary at the end of
  // the run, so we do not currently receive per-batch progress updates.
  // We keep this state for forward-compatibility with a future SSE/polling
  // implementation; for now it stays null while a request is in flight.
  const [evaluationProgress, setEvaluationProgress] = useState<{ processed: number; total: number } | null>(null);
  const [evaluationError, setEvaluationError] = useState<string | null>(null);
  const [evaluationSummary, setEvaluationSummary] = useState<HighlightEvaluation | null>(null);
  const [filterMode, setFilterMode] = useState<FilterMode>('all');
  const [selectedSimilarGroup, setSelectedSimilarGroup] = useState<SimilarGroup | null>(null);
  const [latestSlideshowJobId, setLatestSlideshowJobId] = useState<string | null>(null);

  // --- Highlight Tier (精华) state ---
  const [tierPhotos, setTierPhotos] = useState<TierPhotoItem[]>([]);
  const [tierSlideshowUrls, setTierSlideshowUrls] = useState<Record<string, string>>({});
  const [tierLoading, setTierLoading] = useState(false);
  const [emptySlots, setEmptySlots] = useState<number>(0);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const [tierError, setTierError] = useState<string | null>(null);

  async function fetchGallery() {
    if (!id) return;
    try {
      const res = await authFetch(`/api/my/trips/${id}/gallery`);
      if (res.status === 403) {
        setForbidden(true);
        return;
      }
      if (res.status === 404) {
        setError('相册不存在');
        return;
      }
      if (!res.ok) {
        setError('加载相册数据失败，请稍后重试');
        return;
      }
      const json = await res.json() as GalleryData;
      setData(json);
    } catch {
      setError('加载相册数据失败，请稍后重试');
    }
  }

  async function fetchTrash() {
    if (!id) return;
    try {
      const res = await authFetch(`/api/trips/${id}/trash`);
      if (res.ok) {
        const json = await res.json() as TrashedItem[];
        setTrashedItems(json);
      }
    } catch {
      // silently fail - trash zone is supplementary
    }
  }

  async function fetchHighlightData() {
    if (!id) return;
    try {
      const [hl, groups] = await Promise.all([
        getHighlights(id).catch(() => [] as HighlightPhoto[]),
        getSimilarGroups(id).catch(() => [] as SimilarGroup[]),
      ]);
      setHighlights(hl);
      setSimilarGroups(groups);
    } catch {
      // silently fail - highlight data is supplementary
    }
  }

  async function fetchTierPhotos() {
    if (!id) return;
    setTierLoading(true);
    try {
      const result = await getMyTierPhotos(id);
      setTierPhotos(result.photos);
      // Use per-category slideshowUrls if available, fall back to legacy slideshowUrl
      if (result.slideshowUrls && Object.keys(result.slideshowUrls).length > 0) {
        setTierSlideshowUrls(result.slideshowUrls);
      } else if (result.slideshowUrl) {
        setTierSlideshowUrls({ all: result.slideshowUrl });
      } else {
        setTierSlideshowUrls({});
      }
    } catch {
      setTierPhotos([]);
      setTierSlideshowUrls({});
    } finally {
      setTierLoading(false);
    }
  }

  async function handleTriggerHighlightEvaluation() {
    if (!id || isEvaluating) return;
    setIsEvaluating(true);
    setEvaluationError(null);
    setEvaluationSummary(null);
    setEvaluationProgress(null);
    try {
      const summary = await triggerHighlightEvaluation(id);
      setEvaluationSummary(summary);
      await fetchHighlightData();
      await fetchGallery(); // Refresh gallery to reflect trashed photos
      // Wait a moment for the auto-slideshow to generate (it's fire-and-forget on the server)
      // Then check for the latest slideshow job
      setTimeout(async () => {
        try {
          const res = await authFetch(`/api/slideshow/latest?tripId=${id}`);
          if (res.ok) {
            const job = await res.json() as { id: string; status: string; outputPath?: string };
            if (job.status === 'completed' && job.id) {
              setLatestSlideshowJobId(job.id);
            }
          }
        } catch { /* ignore */ }
      }, 30000); // Wait 30s for slideshow generation to complete
    } catch (err) {
      if (err instanceof HighlightsApiError) {
        if (err.status === 409) {
          setEvaluationError('已有评估正在进行，请稍后再试');
        } else {
          setEvaluationError(err.message || 'AI 评估失败，请稍后重试');
        }
      } else {
        setEvaluationError('AI 评估失败，请稍后重试');
      }
    } finally {
      setIsEvaluating(false);
      setEvaluationProgress(null);
    }
  }

  // Cleanup append timer on unmount
  useEffect(() => {
    return () => {
      if (appendTimerRef.current) clearTimeout(appendTimerRef.current);
    };
  }, []);

  // Fetch tier photos when the tier tab is selected
  useEffect(() => {
    if (filterMode === 'tier') {
      fetchTierPhotos();
    }
  }, [filterMode, id]);

  // --- Append media handlers ---
  const handleAppendClick = useCallback(() => {
    setShowAppend(true);
    setAppendMode('uploading');
  }, []);

  const handleAppendCancel = useCallback(() => {
    setShowAppend(false);
    setAppendMode('idle');
  }, []);

  const handleAllUploaded = useCallback((count: number) => {
    setAppendUploadCount(count);
    setAppendMode('processing');
  }, []);

  const handleAppendProcessed = useCallback(async (_result: ProcessResult) => {
    setAppendProcessResult(_result);
    setShowAppendProcessingLog(true);
  }, []);

  const handleAppendProcessingLogClose = useCallback(async () => {
    setShowAppendProcessingLog(false);
    await fetchGallery();
    await fetchTrash();
    setAppendMode('done');
    appendTimerRef.current = setTimeout(() => {
      setShowAppend(false);
      setAppendMode('idle');
    }, 2000);
  }, [id]);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const res = await authFetch(`/api/my/trips/${id}/gallery`);
        if (cancelled) return;
        if (res.status === 403) {
          setForbidden(true);
          return;
        }
        if (res.status === 404) {
          setError('相册不存在');
          return;
        }
        if (!res.ok) {
          setError('加载相册数据失败，请稍后重试');
          return;
        }
        const json = await res.json() as GalleryData;
        setData(json);
      } catch {
        if (!cancelled) setError('加载相册数据失败，请稍后重试');
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    async function loadTrash() {
      try {
        const res = await authFetch(`/api/trips/${id}/trash`);
        if (!cancelled && res.ok) {
          const json = await res.json() as TrashedItem[];
          setTrashedItems(json);
        }
      } catch {
        // silently fail
      }
    }
    if (id) {
      load();
      loadTrash();
      // Load AI highlight evaluation results (best-effort, ignored if endpoint unavailable).
      fetchHighlightData();
      // Check for latest slideshow video (auto-generated after AI evaluation)
      authFetch(`/api/slideshow/latest?tripId=${id}`).then(async (res) => {
        if (cancelled || !res.ok) return;
        const job = await res.json() as { id: string; status: string };
        if (job.status === 'completed' && job.id) {
          setLatestSlideshowJobId(job.id);
        }
      }).catch(() => { /* ignore */ });
    }
    return () => { cancelled = true; };
  }, [id]);

  // Fetch segment availability when a video is selected
  useEffect(() => {
    if (!selectedVideoId) {
      setVideoHasSegments(false);
      setVideoIsCompiling(false);
      setShowSegmentAdjuster(false);
      return;
    }
    let cancelled = false;
    async function checkSegments() {
      try {
        const res = await authFetch(`/api/media/${selectedVideoId}/segments`);
        if (!cancelled && res.ok) {
          const json = await res.json() as { mediaId: string; segments: unknown[] };
          setVideoHasSegments(json.segments.length > 0);
        }
      } catch {
        // silently fail
      }
    }
    async function checkCompileStatus() {
      try {
        const res = await authFetch(`/api/media/${selectedVideoId}/compile/status`);
        if (!cancelled && res.ok) {
          const json = await res.json() as { status: string };
          setVideoIsCompiling(json.status === 'queued' || json.status === 'running');
        }
      } catch {
        // silently fail
      }
    }
    checkSegments();
    checkCompileStatus();
    return () => { cancelled = true; };
  }, [selectedVideoId]);

  // --- Edit trip info handlers ---
  function openEditModal() {
    if (!data) return;
    setEditTitle(data.trip.title);
    setEditDescription(data.trip.description || '');
    setEditError('');
    setEditModalOpen(true);
  }

  async function handleEditSubmit(e: FormEvent) {
    e.preventDefault();
    if (!data || editTitle.trim().length === 0) return;
    setEditSaving(true);
    setEditError('');
    try {
      const res = await authFetch(`/api/trips/${data.trip.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: editTitle.trim(),
          description: editDescription.trim() || undefined,
        }),
      });
      if (!res.ok) throw new Error('save failed');
      const resData = await res.json();
      setData({
        ...data,
        trip: { ...data.trip, title: resData.title, description: resData.description, updatedAt: resData.updatedAt },
      });
      setEditModalOpen(false);
    } catch {
      setEditError('保存失败，请重试');
    } finally {
      setEditSaving(false);
    }
  }

  // --- Cover image handlers ---
  async function handleSetCover(imageId: string) {
    if (!data) return;
    setCoverSaving(true);
    try {
      await authFetch(`/api/trips/${data.trip.id}/cover`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ imageId }),
      });
      setData({ ...data, trip: { ...data.trip, coverImageId: imageId } });
      setCoverPickerOpen(false);
    } catch {
      // user can retry
    } finally {
      setCoverSaving(false);
    }
  }

  // --- Default image handlers ---
  async function openDefaultPicker(groupId: string) {
    setDefaultPickerGroupId(groupId);
    setDefaultPickerImages([]);
    try {
      const res = await authFetch(`/api/duplicate-groups/${groupId}/images`);
      if (res.ok) {
        const json = await res.json() as { images: GroupMemberImage[] };
        setDefaultPickerImages(json.images);
      } else {
        setDefaultPickerGroupId(null);
      }
    } catch {
      setDefaultPickerGroupId(null);
    }
  }

  async function handleSetDefault(groupId: string, imageId: string) {
    setDefaultSaving(true);
    try {
      await authFetch(`/api/duplicate-groups/${groupId}/default`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ imageId }),
      });
      await fetchGallery();
      setDefaultPickerGroupId(null);
    } catch {
      // user can retry
    } finally {
      setDefaultSaving(false);
    }
  }

  // --- Trash zone handlers ---
  async function handleRestore(mediaId: string) {
    try {
      const res = await authFetch(`/api/media/${mediaId}/restore`, { method: 'PUT' });
      if (!res.ok) throw new Error('restore failed');
      const body = await res.json().catch(() => ({})) as { fileStatus?: string };
      if (body.fileStatus === 'missing') {
        setKeepNotice({ kind: 'warning', text: '已恢复并标记为「我比较重视」，但这张照片的原文件已缺失，无法正常显示。保护记录保留，没有删除任何内容。' });
      } else if (body.fileStatus === 'unavailable') {
        setKeepNotice({ kind: 'warning', text: '已恢复并标记为「我比较重视」，但文件暂时无法读取，请稍后刷新再看。' });
      } else {
        setKeepNotice({ kind: 'ok', text: '已恢复，并标记为「我比较重视」：以后自动处理不会再移走这张照片。' });
      }
      await fetchGallery();
      await fetchTrash();
    } catch {
      setKeepNotice({ kind: 'error', text: '恢复失败，请重试。' });
    }
  }

  async function handleCancelKeep(mediaId: string) {
    if (!window.confirm('取消「我比较重视」后，以后重新处理相册时，这张照片可能再次被自动移到待删除区。确定取消吗？')) return;
    try {
      const res = await authFetch(`/api/media/${mediaId}/keep`, { method: 'DELETE' });
      if (!res.ok) throw new Error('cancel keep failed');
      setKeepNotice({ kind: 'ok', text: '已取消「我比较重视」，照片仍在相册中。' });
      await fetchGallery();
    } catch {
      setKeepNotice({ kind: 'error', text: '取消失败，请重试。' });
    }
  }

  const isUserKept = (mediaId: string) => !!data?.images.find((i) => i.item.id === mediaId)?.userKept;

  async function handleClearTrash() {
    if (!id) return;
    if (!window.confirm('确定要永久删除待删除区中的所有文件吗？此操作不可撤销。')) return;
    try {
      await authFetch(`/api/trips/${id}/trash`, { method: 'DELETE' });
      await fetchGallery();
      await fetchTrash();
    } catch {
      // user can retry
    }
  }

  // --- Multi-select handlers ---
  function toggleSelect(mediaId: string) {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(mediaId)) {
        next.delete(mediaId);
      } else {
        next.add(mediaId);
      }
      return next;
    });
  }

  function exitMultiSelect() {
    setMultiSelectMode(false);
    setSelectedIds(new Set());
  }

  async function handleBatchDelete() {
    if (selectedIds.size === 0) return;
    const keptCount = [...selectedIds].filter(isUserKept).length;
    const keptNote = keptCount > 0 ? `\n其中 ${keptCount} 张曾被你恢复过（我比较重视），删除后将不再受保护。` : '';
    if (!window.confirm(`确定要删除选中的 ${selectedIds.size} 个素材吗？${keptNote}`)) return;
    setBatchDeleting(true);
    try {
      const res = await authFetch(`/api/trips/${id}/media/trash`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mediaIds: [...selectedIds] }),
      });
      if (!res.ok) throw new Error('batch delete failed');
      exitMultiSelect();
      await fetchGallery();
      await fetchTrash();
    } catch {
      // keep selection on failure so user can retry
    } finally {
      setBatchDeleting(false);
    }
  }

  // --- Single delete handler ---
  async function handleSingleDelete(mediaId: string) {
    const question = isUserKept(mediaId)
      ? '这张照片曾被你恢复过（我比较重视），删除后将不再受保护。确定要删除吗？'
      : '确定要删除这张图片吗？';
    if (!window.confirm(question)) return;
    try {
      const res = await authFetch(`/api/trips/${id}/media/trash`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mediaIds: [mediaId] }),
      });
      if (!res.ok) throw new Error('delete failed');
      await fetchGallery();
      await fetchTrash();
    } catch {
      // keep image in place on failure
    }
  }

  // --- Single category change handler ---
  async function handleCategoryChange(mediaId: string, newCategory: string) {
    if (!data) return;
    const img = data.images.find(i => i.item.id === mediaId);
    if (!img) return;
    const oldCategory = img.item.category;
    if (oldCategory === newCategory) {
      setCategoryPickerMediaId(null);
      return;
    }
    // Optimistic update
    setData({
      ...data,
      images: data.images.map(i =>
        i.item.id === mediaId ? { ...i, item: { ...i.item, category: newCategory } } : i
      ),
    });
    setCategoryPickerMediaId(null);
    try {
      const res = await updateCategory(mediaId, newCategory);
      if (!res.ok) throw new Error('category update failed');
    } catch {
      // Revert on failure
      setData(prev => prev ? {
        ...prev,
        images: prev.images.map(i =>
          i.item.id === mediaId ? { ...i, item: { ...i.item, category: oldCategory } } : i
        ),
      } : prev);
    }
  }

  // --- Batch category change handler ---
  async function handleBatchCategoryChange(newCategory: string) {
    if (!data || selectedIds.size === 0) return;
    setBatchCategoryChanging(true);
    setBatchCategoryPickerOpen(false);
    const results = await Promise.allSettled(
      [...selectedIds].map(mediaId => updateCategory(mediaId, newCategory).then(res => {
        if (!res.ok) throw new Error('failed');
        return mediaId;
      }))
    );
    const succeeded = results.filter(r => r.status === 'fulfilled').map(r => (r as PromiseFulfilledResult<string>).value);
    const failedCount = results.filter(r => r.status === 'rejected').length;
    if (succeeded.length > 0) {
      setData(prev => prev ? {
        ...prev,
        images: prev.images.map(i =>
          succeeded.includes(i.item.id) ? { ...i, item: { ...i.item, category: newCategory } } : i
        ),
      } : prev);
    }
    if (failedCount > 0) {
      alert(`${failedCount} 个素材分类更换失败`);
    } else {
      exitMultiSelect();
    }
    setBatchCategoryChanging(false);
  }

  // --- Hooks must be called before any conditional returns (React rules of hooks) ---
  const images = data?.images ?? [];
  const videos = data?.videos ?? [];
  const originalVideos = data?.originalVideos ?? videos;
  const compiledVideos = data?.compiledVideos ?? [];

  const categoryCounts = useMemo(() => {
    const counts: Record<CategoryTab, number> = { all: images.length, landscape: 0, animal: 0, people: 0, other: 0, unclassified: 0 };
    for (const img of images) counts[categoryTabOf(img.item.category)]++;
    return counts;
  }, [images]);

  const filteredImages = useMemo(() => {
    let base = images;
    if (filterMode === 'highlights') {
      const highlightIds = new Set(highlights.filter((h) => h.isHighlight).map((h) => h.photoId));
      base = images.filter((img) => highlightIds.has(img.item.id));
    } else if (filterMode === 'similar-groups') {
      const groupedIds = new Set<string>();
      for (const g of similarGroups) {
        for (const memberId of g.memberPhotoIds) groupedIds.add(memberId);
      }
      base = images.filter((img) => groupedIds.has(img.item.id));
    } else if (filterMode === 'tier') {
      // Tier mode uses its own photo list fetched from getMyTierPhotos; return empty here
      // The tier tab renders tierPhotos directly instead of filteredImages
      return [];
    }
    if (activeCategory === 'all') return base;
    return base.filter((img) => categoryTabOf(img.item.category) === activeCategory);
  }, [images, activeCategory, filterMode, highlights, similarGroups]);

  // Lookup maps for fast highlight badge / similar group rendering.
  const highlightByPhotoId = useMemo(() => {
    const map = new Map<string, HighlightPhoto>();
    for (const h of highlights) {
      if (h.isHighlight) map.set(h.photoId, h);
    }
    return map;
  }, [highlights]);

  const similarGroupByPhotoId = useMemo(() => {
    const map = new Map<string, SimilarGroup>();
    for (const g of similarGroups) {
      for (const memberId of g.memberPhotoIds) {
        // first group wins if a photo somehow appears in multiple
        if (!map.has(memberId)) map.set(memberId, g);
      }
    }
    return map;
  }, [similarGroups]);

  const highlightCount = useMemo(
    () => highlights.filter((h) => h.isHighlight).length,
    [highlights],
  );

  const similarGroupedPhotoCount = useMemo(() => {
    const ids = new Set<string>();
    for (const g of similarGroups) {
      for (const memberId of g.memberPhotoIds) ids.add(memberId);
    }
    return ids.size;
  }, [similarGroups]);

  // Photos for the currently-open similar-group modal.
  const similarGroupPhotos = useMemo(() => {
    if (!selectedSimilarGroup) return [];
    const memberIds = new Set(selectedSimilarGroup.memberPhotoIds);
    return images
      .filter((img) => memberIds.has(img.item.id))
      .map((img) => ({ id: img.item.id, thumbnailUrl: img.thumbnailUrl }));
  }, [selectedSimilarGroup, images]);

  // Image-only subset of selected items, preserving the order users picked them in.
  // Slideshow generation only operates on images; videos in the selection are ignored.
  const selectedImageIds = useMemo(() => {
    const imageIdSet = new Set(images.map((img) => img.item.id));
    return Array.from(selectedIds).filter((mediaId) => imageIdSet.has(mediaId));
  }, [selectedIds, images]);

  // --- Permission check ---
  if (!isLoggedIn || !user) {
    return <div role="alert">请先登录</div>;
  }

  if (loading) {
    return <div role="status" aria-label="加载中">加载中...</div>;
  }

  if (forbidden) {
    return (
      <div style={{ padding: '16px', maxWidth: '1200px', margin: '0 auto', textAlign: 'center' }}>
        <p role="alert" style={{ fontSize: '1.25rem', color: '#666', marginTop: '48px' }}>无权访问此相册</p>
        <Link to="/my" style={{ display: 'inline-block', marginTop: '16px' }}>
          ← 返回我的空间
        </Link>
      </div>
    );
  }

  if (error) {
    return <div role="alert">{error}</div>;
  }

  if (!data) {
    return <div role="alert">未找到相册数据</div>;
  }

  const trip = data!.trip;

  return (
    <div style={{ padding: '16px', maxWidth: '1200px', margin: '0 auto' }}>
      <Link to="/my" style={{ display: 'inline-block', marginBottom: '16px' }}>
        ← 返回我的空间
      </Link>

      <header aria-label="旅行信息">
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <h1>{trip.title}</h1>
          <button
            onClick={openEditModal}
            aria-label="编辑旅行信息"
            data-testid="edit-trip-btn"
            style={{ background: 'none', border: '1px solid #ccc', borderRadius: '4px', padding: '4px 12px', cursor: 'pointer' }}
          >
            ✏️ 编辑
          </button>
          <button
            onClick={handleAppendClick}
            aria-label="追加素材"
            data-testid="append-media-btn"
            style={{ background: 'none', border: '1px solid #ccc', borderRadius: '4px', padding: '4px 12px', cursor: 'pointer' }}
          >
            ➕ 追加素材
          </button>
          {!multiSelectMode && (images.length > 0 || videos.length > 0) && (
            <button
              onClick={() => setMultiSelectMode(true)}
              aria-label="选择"
              data-testid="multi-select-btn"
              style={{ background: 'none', border: '1px solid #ccc', borderRadius: '4px', padding: '4px 12px', cursor: 'pointer' }}
            >
              ☑️ 选择
            </button>
          )}
          {!multiSelectMode && images.length > 0 && (
            <button
              onClick={handleTriggerHighlightEvaluation}
              disabled={isEvaluating}
              aria-label="AI 精华挑选"
              data-testid="highlight-trigger-btn"
              style={{
                background: isEvaluating ? '#f0f0f0' : '#fff8e1',
                border: '1px solid #ffc107',
                borderRadius: '4px',
                padding: '4px 12px',
                cursor: isEvaluating ? 'not-allowed' : 'pointer',
                color: '#b8860b',
              }}
            >
              {isEvaluating ? '⏳ 评估中...' : '✨ AI 精华挑选'}
            </button>
          )}
          {multiSelectMode && (
            <button
              onClick={exitMultiSelect}
              aria-label="取消选择"
              data-testid="multi-select-cancel-btn"
              style={{ background: 'none', border: '1px solid #e74c3c', borderRadius: '4px', padding: '4px 12px', cursor: 'pointer', color: '#e74c3c' }}
            >
              取消
            </button>
          )}
        </div>
        {trip.description && <p style={{ color: '#666' }}>{trip.description}</p>}
        {images.length > 0 && (
          <button
            onClick={() => setCoverPickerOpen(true)}
            aria-label="更换封面图"
            data-testid="change-cover-btn"
            style={{ background: 'none', border: '1px solid #ccc', borderRadius: '4px', padding: '4px 12px', cursor: 'pointer', marginTop: '8px' }}
          >
            🖼️ 更换封面图
          </button>
        )}
      </header>

      {/* Unprocessed media banner */}
      {!showAppend && appendMode !== 'processing' && (() => {
        const unprocessedImages = images.filter(img => img.item.category == null && img.item.avgBrightness == null);
        const hasUnprocessed = unprocessedImages.length > 0;
        if (!hasUnprocessed) return null;
        return (
          <div style={{ border: '1px solid #f0ad4e', borderRadius: '8px', padding: '12px', marginBottom: '16px', background: '#fcf8e3' }}>
            <p style={{ margin: 0 }}>有 {unprocessedImages.length} 个素材尚未处理。</p>
            <button
              onClick={() => { setShowAppend(true); setAppendMode('processing'); }}
              style={{ marginTop: '8px' }}
            >
              开始处理
            </button>
          </div>
        );
      })()}

      {/* AI Highlight evaluation status banner */}
      {(isEvaluating || evaluationError || evaluationSummary) && (
        <div
          data-testid="highlight-status-banner"
          role="status"
          style={{
            border: evaluationError ? '1px solid #e74c3c' : '1px solid #ffc107',
            borderRadius: '8px',
            padding: '12px',
            marginBottom: '16px',
            background: evaluationError ? '#fdecea' : '#fff8e1',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ flex: 1, minWidth: '200px' }}>
            {isEvaluating && (
              <p style={{ margin: 0 }} data-testid="highlight-evaluating-msg">
                {evaluationProgress
                  ? `正在评估... 第 ${evaluationProgress.processed} / ${evaluationProgress.total} 批`
                  : '正在评估...'}
              </p>
            )}
            {!isEvaluating && evaluationError && (
              <p style={{ margin: 0, color: '#c0392b' }} role="alert" data-testid="highlight-error-msg">
                {evaluationError}
              </p>
            )}
            {!isEvaluating && !evaluationError && evaluationSummary && (
              <p style={{ margin: 0 }} data-testid="highlight-success-msg">
                ✨ 评估完成：共选出 {evaluationSummary.highlightCount} 张精华，识别 {evaluationSummary.similarGroupCount} 个相似组
                {evaluationSummary.batchesFailed > 0
                  ? `（${evaluationSummary.batchesFailed} 批处理失败）`
                  : ''}
              </p>
            )}
            {latestSlideshowJobId && !isEvaluating && (
              <p style={{ margin: evaluationSummary ? '8px 0 0 0' : 0 }}>
                <a
                  href={`/api/slideshow/${latestSlideshowJobId}/download`}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ color: '#4a90d9', textDecoration: 'underline' }}
                >
                  🎬 下载精华视频
                </a>
              </p>
            )}
          </div>
          {!isEvaluating && (evaluationError || evaluationSummary) && (
            <button
              onClick={() => {
                setEvaluationError(null);
                setEvaluationSummary(null);
              }}
              aria-label="关闭通知"
              data-testid="highlight-status-dismiss-btn"
              style={{
                background: 'none',
                border: '1px solid #ccc',
                borderRadius: '4px',
                padding: '2px 10px',
                cursor: 'pointer',
              }}
            >
              ×
            </button>
          )}
        </div>
      )}

      {/* Append Media Area */}
      {showAppend && (
        <div data-testid="append-area" style={{ border: '1px solid #ddd', borderRadius: '8px', padding: '16px', marginBottom: '16px', background: '#fafafa' }}>
          {appendMode === 'uploading' && (
            <>
              <div style={{ marginBottom: '16px' }}>
                <h4 style={{ margin: '0 0 8px 0', fontSize: '0.95em' }}>上传图片</h4>
                <FileUploader tripId={id!} onAllUploaded={handleAllUploaded} onVideoUploaded={() => {
                }} onUploadCancelled={(completedCount) => {
                  setAppendUploadCount(completedCount);
                  if (completedCount > 0) {
                    setAppendMode('cancelled');
                  }
                }} />
              </div>
              <div style={{ borderTop: '1px solid #e0e0e0', paddingTop: '12px' }}>
                <h4 style={{ margin: '0 0 8px 0', fontSize: '0.95em' }}>上传视频</h4>
                <p style={{ color: '#666', fontSize: '0.85em', margin: '0 0 8px 0' }}>支持 MP4、MOV、AVI、MKV，大文件自动分片上传</p>
                <VideoUploader
                  tripId={id!}
                  onUploaded={() => {}}
                />
              </div>
              <button
                onClick={handleAppendCancel}
                data-testid="append-cancel-btn"
                style={{ marginTop: '8px' }}
              >
                取消
              </button>
            </>
          )}
          {appendMode === 'cancelled' && (
            <div>
              <p>上传已取消，已成功上传 {appendUploadCount} 个文件。</p>
              <div style={{ display: 'flex', gap: '12px', marginTop: '8px' }}>
                <button onClick={() => setAppendMode('processing')}>
                  处理已上传的素材
                </button>
                <button onClick={() => { setShowAppend(false); setAppendMode('idle'); }}>
                  稍后处理
                </button>
              </div>
            </div>
          )}
          {appendMode === 'processing' && (
            <>
              <p style={{ marginBottom: '8px' }}>开始处理</p>
              <ProcessTrigger tripId={id!} autoStart={true} onProcessed={handleAppendProcessed} />
            </>
          )}
          {appendMode === 'done' && (
            <p data-testid="append-done-msg" style={{ color: 'green', fontWeight: 'bold' }}>追加完成</p>
          )}
        </div>
      )}

      {showAppendProcessingLog && appendProcessResult && (
        <ProcessingLog
          uploadCount={appendUploadCount}
          result={appendProcessResult}
          onClose={handleAppendProcessingLogClose}
        />
      )}

      {images.length > 0 && (
        <section aria-label="图片区域">
          <h2>图片 ({images.length})</h2>
          {(highlightCount > 0 || similarGroupedPhotoCount > 0 || images.length > 0) && (
            <div
              data-testid="highlight-filter-tabs"
              role="radiogroup"
              aria-label="精华筛选"
              style={{ display: 'flex', gap: '8px', marginBottom: '12px', flexWrap: 'wrap' }}
            >
              <button
                onClick={() => setFilterMode('all')}
                role="radio"
                aria-checked={filterMode === 'all'}
                data-testid="highlight-filter-all"
                style={{
                  padding: '6px 16px',
                  borderRadius: '4px',
                  border: filterMode === 'all' ? '2px solid #4a90d9' : '1px solid #ccc',
                  background: filterMode === 'all' ? '#e8f0fe' : '#fff',
                  fontWeight: filterMode === 'all' ? 'bold' : 'normal',
                  cursor: 'pointer',
                }}
              >
                全部 ({images.length})
              </button>
              <button
                onClick={() => setFilterMode('highlights')}
                role="radio"
                aria-checked={filterMode === 'highlights'}
                disabled={highlightCount === 0}
                data-testid="highlight-filter-highlights"
                style={{
                  padding: '6px 16px',
                  borderRadius: '4px',
                  border: filterMode === 'highlights' ? '2px solid #ffc107' : '1px solid #ccc',
                  background: filterMode === 'highlights' ? '#fff8e1' : '#fff',
                  fontWeight: filterMode === 'highlights' ? 'bold' : 'normal',
                  cursor: highlightCount === 0 ? 'not-allowed' : 'pointer',
                  opacity: highlightCount === 0 ? 0.5 : 1,
                  color: '#b8860b',
                }}
              >
                ★ 精选 ({highlightCount})
              </button>
              <button
                onClick={() => setFilterMode('similar-groups')}
                role="radio"
                aria-checked={filterMode === 'similar-groups'}
                disabled={similarGroupedPhotoCount === 0}
                data-testid="highlight-filter-similar-groups"
                style={{
                  padding: '6px 16px',
                  borderRadius: '4px',
                  border: filterMode === 'similar-groups' ? '2px solid #4a90d9' : '1px solid #ccc',
                  background: filterMode === 'similar-groups' ? '#e8f0fe' : '#fff',
                  fontWeight: filterMode === 'similar-groups' ? 'bold' : 'normal',
                  cursor: similarGroupedPhotoCount === 0 ? 'not-allowed' : 'pointer',
                  opacity: similarGroupedPhotoCount === 0 ? 0.5 : 1,
                }}
              >
                🔗 相似组 ({similarGroupedPhotoCount})
              </button>
              <button
                onClick={() => setFilterMode('tier')}
                role="radio"
                aria-checked={filterMode === 'tier'}
                data-testid="highlight-filter-tier"
                style={{
                  padding: '6px 16px',
                  borderRadius: '4px',
                  border: filterMode === 'tier' ? '2px solid #e91e63' : '1px solid #ccc',
                  background: filterMode === 'tier' ? '#fce4ec' : '#fff',
                  fontWeight: filterMode === 'tier' ? 'bold' : 'normal',
                  cursor: 'pointer',
                  color: '#c2185b',
                }}
              >
                💎 精华
              </button>
            </div>
          )}
          <div data-testid="category-tabs" style={{ display: filterMode === 'tier' ? 'none' : 'flex', gap: '8px', marginBottom: '12px', flexWrap: 'wrap' }}>
            {CATEGORY_TABS.map((tab) => (
              <button
                key={tab}
                onClick={() => setActiveCategory(tab)}
                data-testid={`category-tab-${tab}`}
                style={{
                  padding: '6px 16px',
                  borderRadius: '4px',
                  border: activeCategory === tab ? '2px solid #4a90d9' : '1px solid #ccc',
                  background: activeCategory === tab ? '#e8f0fe' : '#fff',
                  fontWeight: activeCategory === tab ? 'bold' : 'normal',
                  cursor: 'pointer',
                }}
              >
                {CATEGORY_LABELS[tab]} ({categoryCounts[tab]})
              </button>
            ))}
          </div>
          {filterMode === 'tier' ? (
            <div data-testid="tier-view">
              {tierLoading ? (
                <div style={{ textAlign: 'center', padding: '32px', color: '#999' }}>加载中...</div>
              ) : tierPhotos.length === 0 && emptySlots === 0 ? (
                <div data-testid="tier-empty" style={{ textAlign: 'center', padding: '32px', color: '#999' }}>
                  暂无精华照片，请先运行精选评估
                </div>
              ) : (
                <>
                  {/* Category quota labels (Requirement 4.3) */}
                  <div data-testid="tier-quota-labels" style={{ display: 'flex', gap: '16px', marginBottom: '12px', flexWrap: 'wrap', fontSize: '0.9rem', color: '#555' }}>
                    {(() => {
                      const quotas: Record<string, { min: number; max: number; label: string }> = {
                        animal: { min: 6, max: 9, label: '动物' },
                        landscape: { min: 3, max: 9, label: '风景' },
                        people: { min: 3, max: 9, label: '人物' },
                      };
                      const counts: Record<string, number> = {};
                      for (const photo of tierPhotos) {
                        const cat = photo.category || 'other';
                        counts[cat] = (counts[cat] || 0) + 1;
                      }
                      return Object.entries(quotas).map(([key, { min, max, label }]) => (
                        <span key={key} data-testid={`tier-quota-${key}`} style={{ padding: '4px 8px', background: '#f5f5f5', borderRadius: '4px' }}>
                          {label}: {counts[key] || 0}/{min}-{max}
                        </span>
                      ));
                    })()}
                  </div>

                  {/* Tier error message */}
                  {tierError && (
                    <div data-testid="tier-error" role="alert" style={{ color: '#d32f2f', marginBottom: '12px', padding: '8px', background: '#fdecea', borderRadius: '4px' }}>
                      {tierError}
                    </div>
                  )}

                  {/* Slideshow videos per category */}
                  {Object.keys(tierSlideshowUrls).length > 0 && (
                    <div data-testid="tier-slideshow" style={{ marginBottom: '16px' }}>
                      {Object.entries(tierSlideshowUrls).map(([cat, url]) => (
                        <div key={cat} style={{ marginBottom: '12px' }}>
                          {cat !== 'all' && <h4 style={{ margin: '0 0 4px 0', color: '#666' }}>{cat === 'animal' ? '🐾 动物' : cat === 'landscape' ? '🏞️ 风景' : cat === 'people' ? '👤 人物' : cat}</h4>}
                          {/* Tier slideshow files are served to owner/admin only via the
                              bearer token, which a plain <video src> cannot send. */}
                          <AuthorizedVideo
                            src={url}
                            controls
                            style={{ width: '100%', maxHeight: '400px', borderRadius: '8px', background: '#000' }}
                            aria-label={`精华视频 - ${cat}`}
                          >
                            您的浏览器不支持视频播放
                          </AuthorizedVideo>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Regenerate slideshow button (Requirements 5.1-5.5) */}
                  <div style={{ marginBottom: '16px' }}>
                    <button
                      data-testid="tier-regenerate-btn"
                      disabled={regenerating}
                      onClick={async () => {
                        if (!id || regenerating) return;
                        setRegenerating(true);
                        setTierError(null);
                        try {
                          const result = await regenerateTierSlideshow(id);
                          setTierSlideshowUrls(result.slideshowUrls);
                        } catch (err) {
                          const msg = err instanceof HighlightsApiError ? err.message : '视频生成失败，请重试';
                          setTierError(msg);
                        } finally {
                          setRegenerating(false);
                        }
                      }}
                      style={{
                        padding: '8px 16px',
                        borderRadius: '6px',
                        border: '1px solid #e91e63',
                        background: regenerating ? '#f5f5f5' : '#fce4ec',
                        color: '#c2185b',
                        cursor: regenerating ? 'not-allowed' : 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px',
                      }}
                    >
                      {regenerating && (
                        <span data-testid="tier-regenerate-spinner" style={{ display: 'inline-block', width: 14, height: 14, border: '2px solid #e91e63', borderTopColor: 'transparent', borderRadius: '50%', animation: 'spin 0.8s linear infinite' }} />
                      )}
                      重新生成视频
                    </button>
                  </div>

                  {/* Tier photo grid with remove buttons and empty slots */}
                  <div
                    data-testid="tier-photo-grid"
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))',
                      gap: '12px',
                    }}
                  >
                    {tierPhotos.map((photo) => (
                      <div
                        key={photo.id}
                        data-testid={`tier-photo-${photo.id}`}
                        style={{
                          borderRadius: '8px',
                          overflow: 'hidden',
                          border: '1px solid #eee',
                          position: 'relative',
                        }}
                      >
                        <AuthorizedImage
                          loading="lazy"
                          src={photo.thumbnailUrl}
                          alt={photo.category || '精华照片'}
                          style={{ width: '100%', aspectRatio: '1', objectFit: 'cover', display: 'block' }}
                        />
                        {/* Remove button overlay (Requirements 1.1-1.4) */}
                        <button
                          data-testid={`tier-remove-btn-${photo.id}`}
                          aria-label="移除精华"
                          onClick={async () => {
                            if (!id) return;
                            const photoToRemove = photo;
                            // Optimistic: remove photo and add empty slot
                            setTierPhotos((prev) => prev.filter((p) => p.id !== photoToRemove.id));
                            setEmptySlots((prev) => prev + 1);
                            setTierError(null);
                            try {
                              await removeFromTier(id, photoToRemove.id);
                            } catch (err) {
                              // Rollback: restore photo and remove empty slot
                              setTierPhotos((prev) => [...prev, photoToRemove]);
                              setEmptySlots((prev) => Math.max(0, prev - 1));
                              const msg = err instanceof HighlightsApiError ? err.message : '移除失败，请重试';
                              setTierError(msg);
                            }
                          }}
                          style={{
                            position: 'absolute',
                            top: 4,
                            right: 4,
                            width: 28,
                            height: 28,
                            borderRadius: '50%',
                            border: 'none',
                            background: 'rgba(0,0,0,0.6)',
                            color: '#fff',
                            fontSize: '1rem',
                            cursor: 'pointer',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            lineHeight: 1,
                          }}
                        >
                          ×
                        </button>
                        {photo.reason && (
                          <div
                            style={{
                              position: 'absolute',
                              bottom: 0,
                              left: 0,
                              right: 0,
                              background: 'rgba(0,0,0,0.6)',
                              color: '#fff',
                              padding: '4px 8px',
                              fontSize: '0.75rem',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                            title={photo.reason}
                          >
                            {photo.reason}
                          </div>
                        )}
                      </div>
                    ))}
                    {/* Empty slots with + icon (Requirements 2.1, 2.3, 2.4) */}
                    {Array.from({ length: emptySlots }).map((_, idx) => (
                      <button
                        key={`empty-slot-${idx}`}
                        data-testid={`tier-empty-slot-${idx}`}
                        aria-label="添加照片"
                        onClick={() => {
                          setPickerOpen(true);
                          setTierError(null);
                        }}
                        style={{
                          borderRadius: '8px',
                          border: '2px dashed #ccc',
                          background: '#fafafa',
                          aspectRatio: '1',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          cursor: 'pointer',
                          fontSize: '2.5rem',
                          color: '#bbb',
                          transition: 'border-color 0.2s, color 0.2s',
                        }}
                        onMouseEnter={(e) => { e.currentTarget.style.borderColor = '#e91e63'; e.currentTarget.style.color = '#e91e63'; }}
                        onMouseLeave={(e) => { e.currentTarget.style.borderColor = '#ccc'; e.currentTarget.style.color = '#bbb'; }}
                      >
                        +
                      </button>
                    ))}
                  </div>

                  {/* PhotoPicker dialog */}
                  {id && (
                    <PhotoPicker
                      tripId={id}
                      open={pickerOpen}
                      onClose={() => setPickerOpen(false)}
                      onSelect={async (photo) => {
                        if (!id) return;
                        setPickerOpen(false);
                        setTierError(null);
                        try {
                          const addedPhoto = await addToTier(id, photo.id);
                          setTierPhotos((prev) => [...prev, addedPhoto]);
                          setEmptySlots((prev) => Math.max(0, prev - 1));
                        } catch (err) {
                          const msg = err instanceof HighlightsApiError ? err.message : '添加失败，请重试';
                          setTierError(msg);
                        }
                      }}
                    />
                  )}
                </>
              )}
            </div>
          ) : filteredImages.length > 0 ? (
          <div
            data-testid="image-grid"
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))',
              gap: '12px',
            }}
          >
            {filteredImages.map((img, idx) => (
              <div
                key={img.item.id}
                data-testid={`image-${img.item.id}`}
                style={{
                  borderRadius: '8px',
                  overflow: 'hidden',
                  border: trip.coverImageId === img.item.id ? '3px solid #4a90d9' : '1px solid #eee',
                  position: 'relative',
                }}
              >
                <div
                  style={{ cursor: 'pointer' }}
                  onClick={() => multiSelectMode ? toggleSelect(img.item.id) : setLightboxIndex(idx)}
                  role="button"
                  tabIndex={0}
                  aria-label={multiSelectMode ? `选择 ${img.item.originalFilename}` : `查看 ${img.item.originalFilename}`}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') multiSelectMode ? toggleSelect(img.item.id) : setLightboxIndex(idx); }}
                >
                  <AuthorizedImage
                    loading="lazy"
                    src={img.thumbnailUrl}
                    alt={img.item.originalFilename}
                    style={{ width: '100%', aspectRatio: '1', objectFit: 'cover', display: 'block' }}
                  />
                </div>
                {highlightByPhotoId.has(img.item.id) && (
                  <HighlightBadge
                    reason={highlightByPhotoId.get(img.item.id)!.reason}
                  />
                )}
                {similarGroupByPhotoId.has(img.item.id) && !multiSelectMode && (
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelectedSimilarGroup(similarGroupByPhotoId.get(img.item.id)!);
                    }}
                    data-testid={`similar-group-btn-${img.item.id}`}
                    aria-label={`查看相似组 ${img.item.originalFilename}`}
                    title="查看相似组"
                    style={{
                      position: 'absolute',
                      top: '36px',
                      right: '4px',
                      background: 'rgba(255,255,255,0.9)',
                      border: '1px solid #ccc',
                      borderRadius: '4px',
                      padding: '2px 8px',
                      fontSize: '0.75rem',
                      cursor: 'pointer',
                      zIndex: 2,
                    }}
                  >
                    🔗 {similarGroupByPhotoId.get(img.item.id)!.memberPhotoIds.length}
                  </button>
                )}
                {img.fileStatus && img.fileStatus !== 'ok' && (
                  <div
                    data-testid={`file-status-${img.item.id}`}
                    role="status"
                    style={{
                      position: 'absolute',
                      left: 0,
                      right: 0,
                      top: '42%',
                      background: 'rgba(138,59,0,0.85)',
                      color: '#fff',
                      fontSize: '0.8rem',
                      padding: '6px 8px',
                      textAlign: 'center',
                      zIndex: 1,
                    }}
                  >
                    {img.fileStatus === 'missing' ? '⚠ 原文件缺失（已保护，未删除）' : '⚠ 文件暂时无法读取'}
                  </div>
                )}
                {img.userKept && !multiSelectMode && (
                  <button
                    onClick={(e) => { e.stopPropagation(); handleCancelKeep(img.item.id); }}
                    data-testid={`user-kept-${img.item.id}`}
                    aria-label={`我比较重视：${img.item.originalFilename}，点击取消`}
                    title="你恢复过这张照片，自动处理不会再移走它。点击可取消。"
                    style={{
                      position: 'absolute',
                      top: '36px',
                      left: '4px',
                      background: 'rgba(255,248,225,0.92)',
                      color: '#8a6d00',
                      border: '1px solid #e6c200',
                      borderRadius: '10px',
                      padding: '2px 8px',
                      minHeight: '24px',
                      fontSize: '0.75rem',
                      cursor: 'pointer',
                      zIndex: 2,
                    }}
                  >
                    ★ 重视
                  </button>
                )}
                {multiSelectMode && (
                  <div
                    data-testid={`select-checkbox-${img.item.id}`}
                    onClick={() => toggleSelect(img.item.id)}
                    style={{
                      position: 'absolute',
                      top: '6px',
                      left: '6px',
                      width: '24px',
                      height: '24px',
                      borderRadius: '4px',
                      border: '2px solid #fff',
                      background: selectedIds.has(img.item.id) ? '#4a90d9' : 'rgba(0,0,0,0.3)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      cursor: 'pointer',
                      color: '#fff',
                      fontSize: '14px',
                      boxShadow: '0 1px 3px rgba(0,0,0,0.3)',
                    }}
                    role="checkbox"
                    aria-checked={selectedIds.has(img.item.id)}
                    aria-label={`选中 ${img.item.originalFilename}`}
                  >
                    {selectedIds.has(img.item.id) ? '✓' : ''}
                  </div>
                )}
                {img.duplicateGroup && img.duplicateGroup.imageCount > 1 && (
                  <button
                    onClick={() => openDefaultPicker(img.duplicateGroup!.id)}
                    aria-label={`更换默认展示图 ${img.item.originalFilename}`}
                    data-testid={`change-default-btn-${img.duplicateGroup.id}`}
                    style={{
                      position: 'absolute',
                      bottom: '4px',
                      right: '4px',
                      background: 'rgba(255,255,255,0.9)',
                      border: '1px solid #ccc',
                      borderRadius: '4px',
                      padding: '2px 8px',
                      fontSize: '0.75rem',
                      cursor: 'pointer',
                    }}
                  >
                    🔄 {img.duplicateGroup.imageCount}张
                  </button>
                )}
                {!multiSelectMode && (
                  <button
                    onClick={(e) => { e.stopPropagation(); setEditingMediaId(img.item.id); }}
                    aria-label={`编辑 ${img.item.originalFilename}`}
                    style={{
                      position: 'absolute',
                      bottom: '4px',
                      left: '4px',
                      background: 'rgba(255,255,255,0.9)',
                      border: '1px solid #ccc',
                      borderRadius: '4px',
                      padding: '2px 8px',
                      fontSize: '0.75rem',
                      cursor: 'pointer',
                    }}
                  >
                    ✏️ 编辑
                  </button>
                )}
                {!multiSelectMode && (
                  <button
                    onClick={(e) => { e.stopPropagation(); handleSingleDelete(img.item.id); }}
                    aria-label={`删除 ${img.item.originalFilename}`}
                    data-testid={`delete-btn-${img.item.id}`}
                    style={{
                      position: 'absolute',
                      top: '4px',
                      right: '4px',
                      background: 'rgba(255,255,255,0.9)',
                      border: '1px solid #ccc',
                      borderRadius: '4px',
                      padding: '2px 8px',
                      fontSize: '0.75rem',
                      cursor: 'pointer',
                    }}
                  >
                    🗑️
                  </button>
                )}
                {!multiSelectMode && (
                  <div style={{ position: 'absolute', top: '4px', left: '4px' }}>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setCategoryPickerMediaId(categoryPickerMediaId === img.item.id ? null : img.item.id);
                      }}
                      aria-label={`更换分类 ${img.item.originalFilename}`}
                      data-testid={`category-label-${img.item.id}`}
                      style={{
                        background: 'rgba(255,255,255,0.9)',
                        border: '1px solid #ccc',
                        borderRadius: '4px',
                        padding: '2px 8px',
                        fontSize: '0.75rem',
                        cursor: 'pointer',
                      }}
                    >
                      {CATEGORY_LABELS[categoryTabOf(img.item.category)]}
                    </button>
                    {categoryPickerMediaId === img.item.id && (
                      <div
                        data-testid={`category-picker-${img.item.id}`}
                        style={{
                          position: 'absolute',
                          top: '100%',
                          left: 0,
                          background: '#fff',
                          border: '1px solid #ccc',
                          borderRadius: '4px',
                          boxShadow: '0 2px 8px rgba(0,0,0,0.15)',
                          zIndex: 10,
                          minWidth: '80px',
                        }}
                      >
                        {(['people', 'animal', 'landscape', 'other'] as const).map(cat => (
                          <button
                            key={cat}
                            onClick={(e) => { e.stopPropagation(); handleCategoryChange(img.item.id, cat); }}
                            data-testid={`category-option-${cat}-${img.item.id}`}
                            style={{
                              display: 'block',
                              width: '100%',
                              padding: '6px 12px',
                              border: 'none',
                              background: img.item.category === cat ? '#e8f0fe' : 'transparent',
                              cursor: 'pointer',
                              textAlign: 'left',
                              fontSize: '0.8rem',
                            }}
                          >
                            {CATEGORY_LABELS[cat]}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
          ) : (
            <div data-testid="empty-category" style={{ textAlign: 'center', padding: '32px', color: '#999' }}>
              该分类下暂无图片
            </div>
          )}
        </section>
      )}

      {videos.length > 0 && (
        <section aria-label="视频区域">
          <h2>视频 ({videos.length})</h2>
          <div data-testid="video-tabs" style={{ display: 'flex', gap: '8px', marginBottom: '12px' }}>
            <button
              onClick={() => setActiveVideoTab('original')}
              data-testid="video-tab-original"
              style={{
                padding: '6px 16px',
                borderRadius: '4px',
                border: activeVideoTab === 'original' ? '2px solid #4a90d9' : '1px solid #ccc',
                background: activeVideoTab === 'original' ? '#e8f0fe' : '#fff',
                fontWeight: activeVideoTab === 'original' ? 'bold' : 'normal',
                cursor: 'pointer',
              }}
            >
              原始视频 ({originalVideos.length})
            </button>
            <button
              onClick={() => setActiveVideoTab('compiled')}
              data-testid="video-tab-compiled"
              style={{
                padding: '6px 16px',
                borderRadius: '4px',
                border: activeVideoTab === 'compiled' ? '2px solid #4a90d9' : '1px solid #ccc',
                background: activeVideoTab === 'compiled' ? '#e8f0fe' : '#fff',
                fontWeight: activeVideoTab === 'compiled' ? 'bold' : 'normal',
                cursor: 'pointer',
              }}
            >
              剪辑视频 ({compiledVideos.length})
            </button>
          </div>
          {activeVideoTab === 'original' && (
            originalVideos.length > 0 ? (
            <div
              data-testid="video-grid"
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))',
                gap: '12px',
              }}
            >
              {originalVideos.map((video) => (
                <div
                  key={video.id}
                  data-testid={`video-${video.id}`}
                  style={{
                    borderRadius: '8px',
                    overflow: 'hidden',
                    border: '1px solid #eee',
                    position: 'relative',
                    cursor: 'pointer',
                  }}
                  role="button"
                  tabIndex={0}
                  aria-label={multiSelectMode ? `选择 ${video.originalFilename}` : `播放 ${video.originalFilename}`}
                  onClick={() => multiSelectMode ? toggleSelect(video.id) : setSelectedVideoId(video.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') multiSelectMode ? toggleSelect(video.id) : setSelectedVideoId(video.id);
                  }}
                >
                  {video.thumbnailUrl ? (
                    <AuthorizedImage
                      loading="lazy"
                      src={videoThumbSrc(video)}
                      alt={video.originalFilename}
                      style={{ width: '100%', aspectRatio: '1', objectFit: 'cover', display: 'block' }}
                    />
                  ) : (
                    <div
                      data-testid={`video-placeholder-${video.id}`}
                      style={{
                        width: '100%',
                        aspectRatio: '1',
                        background: '#e0e0e0',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        fontSize: '2rem',
                      }}
                    >
                      <span role="img" aria-label="视频占位图">🎬</span>
                    </div>
                  )}
                  <div
                    data-testid={`play-icon-${video.id}`}
                    style={{
                      position: 'absolute',
                      top: '50%',
                      left: '50%',
                      transform: 'translate(-50%, -50%)',
                      fontSize: '2.5rem',
                      color: 'rgba(255,255,255,0.9)',
                      textShadow: '0 2px 8px rgba(0,0,0,0.5)',
                      pointerEvents: 'none',
                    }}
                    aria-hidden="true"
                  >
                    ▶
                  </div>
                  {!multiSelectMode && (
                    <div style={{ position: 'absolute', bottom: '4px', right: '4px', display: 'flex', gap: '4px' }}>
                      <button
                        onClick={async (e) => {
                          e.stopPropagation();
                          try {
                            const res = await authFetch(`/api/media/${video.id}/raw`);
                            if (!res.ok) throw new Error('下载失败');
                            const blob = await res.blob();
                            const url = URL.createObjectURL(blob);
                            const a = document.createElement('a');
                            a.href = url;
                            a.download = video.originalFilename || `video-${video.id}.mp4`;
                            document.body.appendChild(a);
                            a.click();
                            document.body.removeChild(a);
                            URL.revokeObjectURL(url);
                          } catch {
                            alert('下载失败，请重试');
                          }
                        }}
                        data-testid={`download-btn-${video.id}`}
                        aria-label={`下载 ${video.originalFilename}`}
                        style={{
                          background: 'rgba(255,255,255,0.9)',
                          border: '1px solid #ccc',
                          borderRadius: '4px',
                          padding: '2px 8px',
                          fontSize: '0.75rem',
                          cursor: 'pointer',
                        }}
                      >
                        ⬇️ 下载
                      </button>
                      <button
                        onClick={(e) => { e.stopPropagation(); setClipEditorVideoId(video.id); }}
                        data-testid={`clip-edit-btn-${video.id}`}
                        aria-label={`智能剪辑 ${video.originalFilename}`}
                        style={{
                          background: 'rgba(255,255,255,0.9)',
                          border: '1px solid #ccc',
                          borderRadius: '4px',
                          padding: '2px 8px',
                          fontSize: '0.75rem',
                          cursor: 'pointer',
                        }}
                      >
                        ✂️ 智能剪辑
                      </button>
                    </div>
                  )}
                  {multiSelectMode && (
                    <div
                      data-testid={`select-checkbox-${video.id}`}
                      onClick={(e) => { e.stopPropagation(); toggleSelect(video.id); }}
                      style={{
                        position: 'absolute',
                        top: '6px',
                        left: '6px',
                        width: '24px',
                        height: '24px',
                        borderRadius: '4px',
                        border: '2px solid #fff',
                        background: selectedIds.has(video.id) ? '#4a90d9' : 'rgba(0,0,0,0.3)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        cursor: 'pointer',
                        color: '#fff',
                        fontSize: '14px',
                        boxShadow: '0 1px 3px rgba(0,0,0,0.3)',
                      }}
                      role="checkbox"
                      aria-checked={selectedIds.has(video.id)}
                      aria-label={`选中 ${video.originalFilename}`}
                    >
                      {selectedIds.has(video.id) ? '✓' : ''}
                    </div>
                  )}
                </div>
              ))}
            </div>
            ) : (
              <div data-testid="empty-original-videos" style={{ textAlign: 'center', padding: '32px', color: '#999' }}>
                暂无原始视频
              </div>
            )
          )}
          {activeVideoTab === 'compiled' && (
            compiledVideos.length > 0 ? (
            <div
              data-testid="compiled-video-grid"
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))',
                gap: '12px',
              }}
            >
              {compiledVideos.map((video) => (
                <div
                  key={video.id}
                  data-testid={`compiled-video-${video.id}`}
                  style={{
                    borderRadius: '8px',
                    overflow: 'hidden',
                    border: '1px solid #eee',
                    position: 'relative',
                    cursor: 'pointer',
                  }}
                  role="button"
                  tabIndex={0}
                  aria-label={multiSelectMode ? `选择 ${video.originalFilename}` : `播放 ${video.originalFilename}`}
                  onClick={() => multiSelectMode ? toggleSelect(video.id) : setSelectedVideoId(video.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') multiSelectMode ? toggleSelect(video.id) : setSelectedVideoId(video.id);
                  }}
                >
                  {video.thumbnailUrl ? (
                    <AuthorizedImage
                      loading="lazy"
                      src={videoThumbSrc(video)}
                      alt={video.originalFilename}
                      style={{ width: '100%', aspectRatio: '1', objectFit: 'cover', display: 'block' }}
                    />
                  ) : (
                    <div
                      data-testid={`video-placeholder-${video.id}`}
                      style={{
                        width: '100%',
                        aspectRatio: '1',
                        background: '#e0e0e0',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        fontSize: '2rem',
                      }}
                    >
                      <span role="img" aria-label="视频占位图">🎬</span>
                    </div>
                  )}
                  <div
                    style={{
                      position: 'absolute',
                      top: '50%',
                      left: '50%',
                      transform: 'translate(-50%, -50%)',
                      fontSize: '2.5rem',
                      color: 'rgba(255,255,255,0.9)',
                      textShadow: '0 2px 8px rgba(0,0,0,0.5)',
                      pointerEvents: 'none',
                    }}
                    aria-hidden="true"
                  >
                    ▶
                  </div>
                  {video.mediaSource === 'merged' && (
                    <div
                      data-testid={`merged-badge-${video.id}`}
                      style={{
                        position: 'absolute',
                        top: '6px',
                        right: '6px',
                        background: 'rgba(74, 144, 217, 0.9)',
                        color: '#fff',
                        borderRadius: '4px',
                        padding: '2px 6px',
                        fontSize: '0.7rem',
                        fontWeight: 'bold',
                      }}
                    >
                      合并
                    </div>
                  )}
                  {!multiSelectMode && (
                    <div style={{ position: 'absolute', bottom: '4px', right: '4px', display: 'flex', gap: '4px' }}>
                      <button
                        onClick={async (e) => {
                          e.stopPropagation();
                          try {
                            const endpoint = video.compiledPath
                              ? `/api/media/${video.id}/download-compiled`
                              : `/api/media/${video.id}/raw`;
                            const res = await authFetch(endpoint);
                            if (!res.ok) throw new Error('下载失败');
                            const blob = await res.blob();
                            const url = URL.createObjectURL(blob);
                            const a = document.createElement('a');
                            a.href = url;
                            a.download = video.originalFilename || `video-${video.id}.mp4`;
                            document.body.appendChild(a);
                            a.click();
                            document.body.removeChild(a);
                            URL.revokeObjectURL(url);
                          } catch {
                            alert('下载失败，请重试');
                          }
                        }}
                        data-testid={`download-compiled-btn-${video.id}`}
                        aria-label={`下载 ${video.originalFilename}`}
                        style={{
                          background: 'rgba(255,255,255,0.9)',
                          border: '1px solid #ccc',
                          borderRadius: '4px',
                          padding: '2px 8px',
                          fontSize: '0.75rem',
                          cursor: 'pointer',
                        }}
                      >
                        ⬇️ 下载
                      </button>
                    </div>
                  )}
                  {multiSelectMode && (
                    <div
                      data-testid={`select-checkbox-${video.id}`}
                      onClick={(e) => { e.stopPropagation(); toggleSelect(video.id); }}
                      style={{
                        position: 'absolute',
                        top: '6px',
                        left: '6px',
                        width: '24px',
                        height: '24px',
                        borderRadius: '4px',
                        border: '2px solid #fff',
                        background: selectedIds.has(video.id) ? '#4a90d9' : 'rgba(0,0,0,0.3)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        cursor: 'pointer',
                        color: '#fff',
                        fontSize: '14px',
                        boxShadow: '0 1px 3px rgba(0,0,0,0.3)',
                      }}
                      role="checkbox"
                      aria-checked={selectedIds.has(video.id)}
                      aria-label={`选中 ${video.originalFilename}`}
                    >
                      {selectedIds.has(video.id) ? '✓' : ''}
                    </div>
                  )}
                </div>
              ))}
            </div>
            ) : (
              <div data-testid="empty-compiled-videos" style={{ textAlign: 'center', padding: '32px', color: '#999' }}>
                暂无剪辑视频
              </div>
            )
          )}
        </section>
      )}

      {/* Audio Library Section */}
      <section aria-label="音频库管理" style={{ marginTop: '24px' }}>
        <button
          onClick={() => setShowAudioLibrary(!showAudioLibrary)}
          data-testid="audio-library-toggle-btn"
          aria-expanded={showAudioLibrary}
          style={{
            background: 'none',
            border: '1px solid #ccc',
            borderRadius: '4px',
            padding: '8px 16px',
            cursor: 'pointer',
            fontSize: '1rem',
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
          }}
        >
          🎵 {showAudioLibrary ? '收起音频库' : '音频库'}
        </button>
        {showAudioLibrary && (
          <div
            data-testid="audio-library-section"
            style={{
              marginTop: '12px',
              border: '1px solid #e0e0e0',
              borderRadius: '8px',
              background: '#fafafa',
            }}
          >
            <AudioLibraryPanel />
          </div>
        )}
      </section>

      {keepNotice && (
        <div
          role={keepNotice.kind === 'ok' ? 'status' : 'alert'}
          data-testid="keep-notice"
          style={{
            marginTop: '16px',
            padding: '8px 12px',
            borderRadius: '6px',
            fontSize: '0.85rem',
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            background: keepNotice.kind === 'error' ? '#fdecea' : keepNotice.kind === 'warning' ? '#fff3e0' : '#fff8e1',
            color: keepNotice.kind === 'error' ? '#b71c1c' : keepNotice.kind === 'warning' ? '#8a3b00' : '#6d5300',
          }}
        >
          <span style={{ flex: 1 }}>{keepNotice.text}</span>
          <button onClick={() => setKeepNotice(null)} aria-label="关闭提示" style={{ background: 'none', border: 'none', cursor: 'pointer' }}>×</button>
        </div>
      )}

      {/* Trash Zone */}
      {trashedItems.length > 0 && (
        <section aria-label="待删除区" data-testid="trash-zone" style={{ marginTop: '24px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '12px' }}>
            <h2>待删除区 ({trashedItems.length})</h2>
            <button
              onClick={handleClearTrash}
              data-testid="trash-clear-btn"
              style={{
                background: '#e74c3c',
                color: '#fff',
                border: 'none',
                borderRadius: '4px',
                padding: '4px 12px',
                cursor: 'pointer',
              }}
            >
              🗑️ 清空待删除区
            </button>
          </div>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))',
              gap: '12px',
            }}
          >
            {trashedItems.map((item) => {
              const partner = comparePartner(item, 'final');
              const desc = describeLink(item);
              const toneColor = desc?.tone === 'ok' ? '#2e7d32' : desc?.tone === 'warn' ? '#b45309' : '#555';
              return (
              <div
                key={item.id}
                data-testid={`trash-item-${item.id}`}
                style={{
                  borderRadius: '8px',
                  overflow: 'hidden',
                  border: '1px solid #f0c0c0',
                  background: '#fff5f5',
                  display: 'flex',
                  flexDirection: 'column',
                }}
              >
                <div style={{ display: 'flex', gap: '2px', position: 'relative' }}>
                  <button
                    onClick={() => openCompare(item)}
                    aria-label={partner ? `对比 ${item.originalFilename} 和保留的照片` : `查看大图 ${item.originalFilename}`}
                    style={{ flex: 1, padding: 0, border: 'none', background: 'none', cursor: 'zoom-in', position: 'relative' }}
                  >
                    <AuthorizedImage
                      loading="lazy"
                      src={item.thumbnailUrl}
                      alt={item.originalFilename}
                      style={{ width: '100%', aspectRatio: '1', objectFit: 'cover', display: 'block' }}
                    />
                    <span style={{ position: 'absolute', left: 4, top: 4, background: 'rgba(180,40,40,0.85)', color: '#fff', fontSize: '0.7rem', padding: '1px 6px', borderRadius: '8px' }}>已移走</span>
                  </button>
                  {partner && (
                    <button
                      onClick={() => openCompare(item)}
                      data-testid={`trash-keeper-${item.id}`}
                      aria-label={`对比 ${item.originalFilename} 和保留的 ${partner.originalFilename}`}
                      style={{ flex: 1, padding: 0, border: 'none', background: 'none', cursor: 'zoom-in', position: 'relative' }}
                    >
                      <AuthorizedImage
                        loading="lazy"
                        src={partner.thumbnailUrl}
                        alt={partner.originalFilename}
                        style={{ width: '100%', aspectRatio: '1', objectFit: 'cover', display: 'block', opacity: partner.fileStatus && partner.fileStatus !== 'ok' ? 0.4 : 1 }}
                      />
                      <span style={{ position: 'absolute', left: 4, top: 4, background: item.link?.state === 'ok' ? 'rgba(46,125,50,0.85)' : 'rgba(90,90,90,0.85)', color: '#fff', fontSize: '0.7rem', padding: '1px 6px', borderRadius: '8px' }}>{partnerLabel(item)}</span>
                    </button>
                  )}
                  {item.fileStatus && item.fileStatus !== 'ok' && (
                    <div data-testid={`trash-file-${item.id}`} style={{ position: 'absolute', left: 0, right: 0, bottom: 0, background: 'rgba(138,59,0,0.85)', color: '#fff', fontSize: '0.75rem', padding: '4px', textAlign: 'center' }}>
                      {item.fileStatus === 'missing' ? '⚠ 这张照片的文件已缺失' : '⚠ 文件暂时无法读取'}
                    </div>
                  )}
                </div>
                <div style={{ padding: '8px', display: 'flex', flexDirection: 'column', gap: '4px', flex: 1 }}>
                  <div style={{ fontSize: '0.85rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {item.originalFilename}
                  </div>
                  <div style={{ fontSize: '0.75rem', color: '#e74c3c' }}>
                    原因: {formatTrashedReason(item.trashedReason)}
                    {item.link?.stage ? `（${formatStage(item.link.stage)}）` : ''}
                  </div>
                  {desc && (
                    <div data-testid={`trash-link-${item.id}`} data-state={item.link?.state} style={{ fontSize: '0.75rem', color: toneColor }}>
                      {desc.text}
                    </div>
                  )}
                  <div style={{ display: 'flex', gap: '6px', marginTop: 'auto', paddingTop: '4px' }}>
                    <button
                      onClick={() => openCompare(item)}
                      data-testid={`trash-compare-${item.id}`}
                      style={{ flex: 1, background: 'none', border: '1px solid #ccc', borderRadius: '4px', padding: '4px 6px', cursor: 'pointer', minHeight: '32px' }}
                    >
                      {partner ? '对比' : '查看大图'}
                    </button>
                    <button
                      onClick={() => handleRestore(item.id)}
                      data-testid={`trash-restore-${item.id}`}
                      style={{ flex: 2, background: 'none', border: '1px solid #ccc', borderRadius: '4px', padding: '4px 6px', cursor: 'pointer', minHeight: '32px' }}
                    >
                      恢复（并标记为重视）
                    </button>
                  </div>
                </div>
              </div>
              );
            })}
          </div>
        </section>
      )}

      {compareItem && (
        <TrashCompareViewer
          item={compareItem}
          gone={compareGone}
          onClose={() => setCompareItem(null)}
          onRestore={async (mediaId) => { await handleRestore(mediaId); setCompareItem(null); }}
        />
      )}

      {/* Video Player Modal */}
      {selectedVideoId && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="视频播放"
          data-testid="video-player-modal"
          onClick={(e) => { if (e.target === e.currentTarget) setSelectedVideoId(null); }}
          style={{
            // Taller-than-viewport content must stay scrollable to its top: align-items:center
            // would push it above the scroll origin, so the inner box centres with auto margins
            // (which collapse to 0 when the content overflows).
            position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.8)',
            display: 'flex', alignItems: 'flex-start', justifyContent: 'center', zIndex: 1000,
            overflowY: 'auto', padding: '24px 0',
          }}
        >
          <div style={{ width: '90%', maxWidth: '900px', margin: 'auto 0' }} onClick={(e) => e.stopPropagation()}>
            <VideoPlayer
              authorized
              videoUrl={`/api/media/${selectedVideoId}/original`}
              mimeType={videos.find(v => v.id === selectedVideoId)?.mimeType || 'video/mp4'}
              onClose={() => setSelectedVideoId(null)}
            />

            {/* Compilation Preview Section */}
            <div style={{ marginTop: '16px' }}>
              <CompilationPreview
                key={`compilation-${selectedVideoId}-${audioVersion}`}
                mediaId={selectedVideoId}
                compiledPath={videos.find(v => v.id === selectedVideoId)?.compiledPath ?? null}
                hasSegments={videoHasSegments}
                isProcessing={videoIsCompiling}
              />

              {/* 重新生成 button — shown when compiled video exists */}
              {videos.find(v => v.id === selectedVideoId)?.compiledPath && videoHasSegments && !showSegmentAdjuster && (
                <button
                  onClick={() => setShowSegmentAdjuster(true)}
                  data-testid="regenerate-btn"
                  style={{
                    marginTop: '12px',
                    padding: '8px 20px',
                    backgroundColor: '#ff9800',
                    color: '#fff',
                    border: 'none',
                    borderRadius: 4,
                    cursor: 'pointer',
                    fontSize: '0.9rem',
                  }}
                >
                  重新生成
                </button>
              )}

              {/* Segment Adjuster */}
              {showSegmentAdjuster && (
                <div style={{ marginTop: '16px' }}>
                  <SegmentAdjuster
                    mediaId={selectedVideoId}
                    onClose={() => setShowSegmentAdjuster(false)}
                    onCompileStarted={() => {
                      setShowSegmentAdjuster(false);
                      setVideoIsCompiling(true);
                    }}
                  />
                </div>
              )}

              {/* Audio Picker — shown when compiled video exists */}
              {videos.find(v => v.id === selectedVideoId)?.compiledPath && (
                <div style={{ marginTop: '16px' }}>
                  <AudioPicker
                    mediaId={selectedVideoId}
                    videoDuration={0}
                    currentAudioTrackId={videos.find(v => v.id === selectedVideoId)?.audioTrackId}
                    onApply={async (trackId: string, trimStart?: number, trimEnd?: number) => {
                      try {
                        const res = await authFetch(`/api/media/${selectedVideoId}/apply-audio`, {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ audioTrackId: trackId, trimStart, trimEnd }),
                        });
                        if (res.ok) {
                          setAudioVersion(v => v + 1);
                          await fetchGallery();
                        }
                      } catch {
                        // user can retry
                      }
                    }}
                    onRemove={async () => {
                      try {
                        const res = await authFetch(`/api/media/${selectedVideoId}/applied-audio`, {
                          method: 'DELETE',
                        });
                        if (res.ok) {
                          setAudioVersion(v => v + 1);
                          await fetchGallery();
                        }
                      } catch {
                        // user can retry
                      }
                    }}
                  />
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ClipEditor Modal */}
      {clipEditorVideoId && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="智能剪辑"
          data-testid="clip-editor-modal"
          onClick={(e) => { if (e.target === e.currentTarget) setClipEditorVideoId(null); }}
          style={{
            position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)',
            display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000,
            padding: '24px',
          }}
        >
          <div style={{ width: '90%', maxWidth: '800px', maxHeight: '90vh', overflowY: 'auto' }}>
            <ClipEditor
              mediaId={clipEditorVideoId}
              tripId={id!}
              onClose={() => setClipEditorVideoId(null)}
              onPublished={() => {
                const vid = clipEditorVideoId;
                setThumbRevision((r) => ({ ...r, [vid]: (r[vid] ?? 0) + 1 }));
                void fetchGallery();
              }}
            />
          </div>
        </div>
      )}

      {images.length === 0 && videos.length === 0 && (
        <div aria-label="空状态" style={{ textAlign: 'center', padding: '48px', color: '#999' }}>
          这次旅行还没有素材，快去上传吧！
        </div>
      )}

      {lightboxIndex !== null && (
        <Lightbox
          images={filteredImages.map((img) => ({
            originalUrl: img.originalUrl,
            alt: img.item.originalFilename,
          }))}
          currentIndex={lightboxIndex}
          onClose={() => setLightboxIndex(null)}
          onPrev={() => setLightboxIndex((i) => (i !== null && i > 0 ? i - 1 : i))}
          onNext={() => setLightboxIndex((i) => (i !== null && i < filteredImages.length - 1 ? i + 1 : i))}
        />
      )}

      {/* Image Editor */}
      {editingMediaId && (() => {
        const editImg = images.find(img => img.item.id === editingMediaId);
        if (!editImg) return null;
        return (
          <ImageEditor
            mediaId={editingMediaId}
            originalUrl={`/api/media/${editingMediaId}/raw`}
            onClose={() => setEditingMediaId(null)}
            onSaved={() => { setEditingMediaId(null); fetchGallery(); }}
          />
        );
      })()}

      {/* Multi-select bottom action bar */}
      {multiSelectMode && selectedIds.size > 0 && (
        <div
          data-testid="multi-select-action-bar"
          style={{
            position: 'fixed',
            bottom: 0,
            left: 0,
            right: 0,
            background: '#fff',
            borderTop: '1px solid #ddd',
            padding: '12px 24px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            zIndex: 999,
            boxShadow: '0 -2px 8px rgba(0,0,0,0.1)',
          }}
        >
          <span style={{ fontSize: '0.95rem' }}>已选 {selectedIds.size} 项</span>
          <div style={{ display: 'flex', gap: '8px', position: 'relative' }}>
            {selectedImageIds.length >= 2 && (
              <button
                onClick={() => {
                  setShowSlideshowDialog(true);
                  setSlideshowGenerating(true);
                }}
                disabled={slideshowGenerating || batchDeleting || batchCategoryChanging}
                data-testid="generate-slideshow-btn"
                aria-label="生成幻灯片视频"
                style={{
                  background: '#ff9800',
                  color: '#fff',
                  border: 'none',
                  borderRadius: '4px',
                  padding: '8px 20px',
                  cursor: slideshowGenerating ? 'not-allowed' : 'pointer',
                  fontSize: '0.95rem',
                }}
              >
                {slideshowGenerating ? '生成中...' : '🎬 生成幻灯片视频'}
              </button>
            )}
            <button
              onClick={handleBatchDelete}
              disabled={batchDeleting || batchCategoryChanging}
              data-testid="batch-delete-btn"
              style={{
                background: '#e74c3c',
                color: '#fff',
                border: 'none',
                borderRadius: '4px',
                padding: '8px 20px',
                cursor: batchDeleting ? 'not-allowed' : 'pointer',
                fontSize: '0.95rem',
              }}
            >
              {batchDeleting ? '删除中...' : '删除选中'}
            </button>
            <div style={{ position: 'relative' }}>
              <button
                onClick={() => setBatchCategoryPickerOpen(!batchCategoryPickerOpen)}
                disabled={batchCategoryChanging}
                data-testid="batch-category-btn"
                style={{
                  background: '#4a90d9',
                  color: '#fff',
                  border: 'none',
                  borderRadius: '4px',
                  padding: '8px 20px',
                  cursor: batchCategoryChanging ? 'not-allowed' : 'pointer',
                  fontSize: '0.95rem',
                }}
              >
                {batchCategoryChanging ? '更换中...' : '更换分类'}
              </button>
              {batchCategoryPickerOpen && (
                <div
                  data-testid="batch-category-picker"
                  style={{
                    position: 'absolute',
                    bottom: '100%',
                    right: 0,
                    marginBottom: '4px',
                    background: '#fff',
                    border: '1px solid #ccc',
                    borderRadius: '4px',
                    boxShadow: '0 2px 8px rgba(0,0,0,0.15)',
                    zIndex: 10,
                    minWidth: '100px',
                  }}
                >
                  {(['people', 'animal', 'landscape', 'other'] as const).map(cat => (
                    <button
                      key={cat}
                      onClick={() => handleBatchCategoryChange(cat)}
                      data-testid={`batch-category-option-${cat}`}
                      style={{
                        display: 'block',
                        width: '100%',
                        padding: '8px 16px',
                        border: 'none',
                        background: 'transparent',
                        cursor: 'pointer',
                        textAlign: 'left',
                        fontSize: '0.9rem',
                      }}
                    >
                      {CATEGORY_LABELS[cat]}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Slideshow Video Generation Dialog */}
      {showSlideshowDialog && (
        <SlideshowDialog
          tripId={id!}
          photoIds={selectedImageIds}
          onClose={() => {
            setShowSlideshowDialog(false);
            setSlideshowGenerating(false);
          }}
          onComplete={() => {
            // Generation succeeded — clear the busy flag so the toolbar
            // button is no longer disabled. The dialog stays open so the
            // user can preview and download the video; closing is handled
            // by the dialog's own close button.
            setSlideshowGenerating(false);
          }}
        />
      )}

      {/* Edit Trip Info Modal */}
      {editModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="编辑旅行信息"
          data-testid="edit-trip-modal"
          onClick={(e) => { if (e.target === e.currentTarget) setEditModalOpen(false); }}
          style={{
            position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)',
            display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000,
          }}
        >
          <div style={{ background: '#fff', borderRadius: '8px', padding: '24px', width: '90%', maxWidth: '480px' }}>
            <h2 style={{ marginTop: 0 }}>编辑旅行信息</h2>
            <form onSubmit={handleEditSubmit}>
              <div style={{ marginBottom: '12px' }}>
                <label htmlFor="edit-title">旅行标题 *</label>
                <input
                  id="edit-title"
                  type="text"
                  value={editTitle}
                  onChange={(e) => setEditTitle(e.target.value)}
                  style={{ display: 'block', width: '100%', padding: '8px', boxSizing: 'border-box' }}
                  required
                />
              </div>
              <div style={{ marginBottom: '12px' }}>
                <label htmlFor="edit-description">旅行说明</label>
                <textarea
                  id="edit-description"
                  value={editDescription}
                  onChange={(e) => setEditDescription(e.target.value)}
                  style={{ display: 'block', width: '100%', padding: '8px', boxSizing: 'border-box', minHeight: '80px' }}
                />
              </div>
              {editError && <p role="alert" style={{ color: 'red' }}>{editError}</p>}
              <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
                <button type="button" onClick={() => setEditModalOpen(false)} data-testid="edit-cancel-btn">取消</button>
                <button type="submit" disabled={editTitle.trim().length === 0 || editSaving} data-testid="edit-save-btn">
                  {editSaving ? '保存中...' : '保存'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Cover Image Picker Modal */}
      {coverPickerOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="选择封面图"
          data-testid="cover-picker-modal"
          onClick={(e) => { if (e.target === e.currentTarget) setCoverPickerOpen(false); }}
          style={{
            position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)',
            display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000,
          }}
        >
          <div style={{ background: '#fff', borderRadius: '8px', padding: '24px', width: '90%', maxWidth: '600px', maxHeight: '80vh', overflow: 'auto' }}>
            <h2 style={{ marginTop: 0 }}>选择封面图</h2>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(120px, 1fr))', gap: '8px' }}>
              {images.map((img) => (
                <button
                  key={img.item.id}
                  onClick={() => handleSetCover(img.item.id)}
                  disabled={coverSaving}
                  data-testid={`cover-pick-${img.item.id}`}
                  aria-label={`设为封面 ${img.item.originalFilename}`}
                  style={{
                    padding: 0, border: trip.coverImageId === img.item.id ? '3px solid #4a90d9' : '2px solid transparent',
                    borderRadius: '4px', cursor: 'pointer', background: 'none', overflow: 'hidden',
                  }}
                >
                  <AuthorizedImage loading="lazy" src={img.thumbnailUrl} alt={img.item.originalFilename} style={{ width: '100%', aspectRatio: '1', objectFit: 'cover', display: 'block' }} />
                </button>
              ))}
            </div>
            <div style={{ marginTop: '12px', textAlign: 'right' }}>
              <button onClick={() => setCoverPickerOpen(false)} data-testid="cover-cancel-btn">关闭</button>
            </div>
          </div>
        </div>
      )}

      {/* Similar Group Panel Modal */}
      {selectedSimilarGroup && (
        <SimilarGroupPanel
          group={selectedSimilarGroup}
          photos={similarGroupPhotos}
          onClose={() => setSelectedSimilarGroup(null)}
        />
      )}

      {/* Default Image Picker Modal */}
      {defaultPickerGroupId && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="选择默认展示图"
          data-testid="default-picker-modal"
          onClick={(e) => { if (e.target === e.currentTarget) setDefaultPickerGroupId(null); }}
          style={{
            position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)',
            display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000,
          }}
        >
          <div style={{ background: '#fff', borderRadius: '8px', padding: '24px', width: '90%', maxWidth: '600px', maxHeight: '80vh', overflow: 'auto' }}>
            <h2 style={{ marginTop: 0 }}>选择默认展示图</h2>
            {defaultPickerImages.length === 0 ? (
              <p>加载中...</p>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(120px, 1fr))', gap: '8px' }}>
                {defaultPickerImages.map((img) => (
                  <button
                    key={img.id}
                    onClick={() => handleSetDefault(defaultPickerGroupId, img.id)}
                    disabled={defaultSaving}
                    data-testid={`default-pick-${img.id}`}
                    aria-label={`设为默认展示图 ${img.originalFilename}`}
                    style={{
                      padding: 0, border: '2px solid transparent',
                      borderRadius: '4px', cursor: 'pointer', background: 'none', overflow: 'hidden',
                    }}
                  >
                    <AuthorizedImage loading="lazy" src={img.thumbnailUrl} alt={img.originalFilename} style={{ width: '100%', aspectRatio: '1', objectFit: 'cover', display: 'block' }} />
                  </button>
                ))}
              </div>
            )}
            <div style={{ marginTop: '12px', textAlign: 'right' }}>
              <button onClick={() => setDefaultPickerGroupId(null)} data-testid="default-cancel-btn">关闭</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
