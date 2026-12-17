import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ChangeEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api, ApiError, errorMessage } from '../../api/client';
import { useApi } from '../../api/hooks';
import { paths } from '../../api/paths';
import type { AnalysisJob, DayResponse, MealItem, MealSlot } from '../../api/types';
import { Button, Card, EmptyState, ErrorNotice, Field, IconButton, IconCamera, IconChevronLeft, IconEdit, IconImage, IconPlus, Loading, useToast } from '../../design';
import { SLOT_LABEL, SLOTS } from '../../lib/constants';
import { formatDateLong, isValidDate, isValidTime, kstIso, mealSlotForHour } from '../../lib/date';
import { cropFile, resizeFile } from '../../lib/image';
import { patient } from '../../lib/patient';
import { useServerTime } from '../../time/ServerTime';
import { useFit } from './FitLayout';
import { InAppCamera } from './InAppCamera';
import { IntakeCard } from './IntakeCard';
import { FoodCard } from './FoodCard';
import { draftFromAnalysis, draftToPayload, draftTotals, emptyDraft, evaluateDraft, type DraftItem } from './ItemEditor';
import { EditItemSheet, MealCard, MealTotal } from './MealCard';

type Stage = 'choose' | 'camera' | 'analyzing' | 'review';
const FINAL = new Set(['succeeded', 'failed', 'canceled', 'expired']);
/** 이보다 작은 JPEG 는 그대로 보낸다. 그 밖에는 올리기 전에 줄여서 업로드 시간을 아낀다. */
const SEND_AS_IS_BYTES = 400_000;
/** 앨범에서 한 번에 고를 수 있는 사진 수 (음식 사진 + 영양성분처럼 같은 끼니의 사진). 촬영은 1장 */
const MAX_PHOTOS = 2;
/** 이만큼 지나도 끝나지 않으면 "조금 더 걸리고 있어요"로 바꾼다 */
const SLOW_AFTER_MS = 12_000;

/** 앱 안 카메라(getUserMedia)는 HTTPS(또는 localhost)에서만 쓸 수 있다 */
const inAppCameraSupported = () => window.isSecureContext && !!navigator.mediaDevices?.getUserMedia;

/**
 * 식단: 그날 먹은 것(섭취 합계)을 먼저 보여 주고, 바로 아래에서 사진 찍기 / 앨범 / 직접 입력으로 기록한다.
 *  기록 흐름: (사진이면) 서버 분석 작업 → 결과 확인·수정 → 저장. 음식 사진과 영양성분표 사진을 모두 읽는다.
 *  - 확인 화면: 음식마다 번호가 붙은 카드 하나. 접힌 카드는 이름·먹은 양·kcal 만 보이고, 누르면 그 음식만 펼쳐서 고친다.
 *  - 사진은 메모리에서만 다루고 기기에 저장하지 않는다. 분석이 끝나면(늦어도 저장하거나 화면을 떠날 때) 참조를 버린다.
 *  - 읽은 숫자가 갈리면 서버가 표의 위치를 알려 준다 → 원본에서 그 영역만 잘라 한 번 더 올린다 (사용자는 아무것도 하지 않는다).
 *  - 분석 중에 떠나면 서버에 취소를 보내 임시 이미지를 즉시 파기하게 한다.
 */
export function MealNewPage() {
  const { today, nowKst } = useServerTime();
  const { revision, changed } = useFit();
  const toast = useToast();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const paramDate = params.get('date') ?? undefined;
  const date = isValidDate(paramDate) && paramDate <= today ? paramDate : today;
  /** 지난 날짜의 기록 화면에서 "식단" 탭으로 들어온 경우: 저장하면 그 화면으로 돌아간다 */
  const fromDayPage = isValidDate(paramDate) && paramDate <= today;

  const day = useApi<DayResponse>(paths.day(date), [revision]);
  const [editing, setEditing] = useState<MealItem | null>(null);

  const [stage, setStage] = useState<Stage>('choose');
  const [previewUrls, setPreviewUrls] = useState<string[]>([]);
  /** 읽은 숫자를 다시 확인하는 단계인지 (표 영역을 잘라 다시 올리는 중) */
  const [verifying, setVerifying] = useState(false);
  /** 분석이 오래 걸리는 중인지 (AI 서버가 붐비면 서버가 다시 시도하며 기다린다) */
  const [slow, setSlow] = useState(false);
  const [job, setJob] = useState<AnalysisJob | null>(null);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [cameraFailed, setCameraFailed] = useState(false);
  const [drafts, setDrafts] = useState<DraftItem[]>([]);
  /** 펼쳐 놓은 음식 (한 번에 하나만). null 이면 모두 접혀 있다 */
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [source, setSource] = useState<'ai' | 'manual'>('manual');
  const [time, setTime] = useState(() => (date === today ? nowKst().time : '12:00'));
  const [slot, setSlot] = useState<MealSlot>(() => mealSlotForHour(date === today ? nowKst().hour : 12));
  const [slotTouched, setSlotTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [tried, setTried] = useState(false);

  /** 서버에 보낸(줄인) 사진: "다시 분석"에 쓴다 */
  const imagesRef = useRef<Blob[]>([]);
  /** 고르거나 찍은 원본: 표 영역을 잘라 다시 올릴 때만 쓴다 */
  const originalsRef = useRef<Blob[]>([]);
  const jobIdRef = useRef<string | null>(null);
  const pollAbort = useRef<AbortController | null>(null);
  const albumInput = useRef<HTMLInputElement>(null);
  const nativeCamInput = useRef<HTMLInputElement>(null);

  // 정리: 진행 중 분석 취소(서버 임시 이미지 즉시 파기), 이미지 참조 제거
  useEffect(() => {
    return () => {
      pollAbort.current?.abort();
      const id = jobIdRef.current;
      if (id) void api(`/meals/analyze/${id}`, { method: 'DELETE' }).catch(() => undefined);
      imagesRef.current = [];
      originalsRef.current = [];
    };
  }, []);
  useEffect(() => {
    return () => {
      for (const url of previewUrls) URL.revokeObjectURL(url);
    };
  }, [previewUrls]);

  /** 사진을 놓는다: 메모리의 사진과 미리보기 주소를 모두 버린다 */
  const dropImages = useCallback(() => {
    imagesRef.current = [];
    originalsRef.current = [];
    setPreviewUrls([]);
  }, []);

  const onTimeChange = (v: string) => {
    setTime(v);
    if (!slotTouched && isValidTime(v)) setSlot(mealSlotForHour(Number(v.slice(0, 2))));
  };

  /** 새 기록을 시작할 때: 먹은 시각과 끼니를 지금 기준으로 다시 맞춘다 */
  const resetEntry = () => {
    const now = date === today ? nowKst() : null;
    setTime(now ? now.time : '12:00');
    setSlot(mealSlotForHour(now ? now.hour : 12));
    setSlotTouched(false);
    setTried(false);
    setSaveError(null);
    setAnalysisError(null);
    setJob(null);
  };

  const backToChoose = () => {
    dropImages();
    setDrafts([]);
    setOpenKey(null);
    setStage('choose');
  };

  const startManual = () => {
    const first = emptyDraft();
    resetEntry();
    setSource('manual');
    setDrafts([first]);
    setOpenKey(first.key);
    setStage('review');
  };

  /**
   * 음식을 펴고 접는다. 다른 음식을 펴면 펼쳐 있던 것은 접힌다 → 위쪽 카드의 높이가 달라져 화면이 밀린다.
   * 누른 머리가 손가락 아래 그 자리에 그대로 있도록, 바뀐 만큼 스크롤을 맞춘다.
   * (펼친 카드의 머리는 화면 위에 붙어 있을 수 있어서, 바뀐 뒤의 자리는 카드로 잰다)
   */
  const keepInPlace = useRef<{ card: HTMLElement; top: number } | null>(null);
  const toggleFood = (key: string, head: HTMLElement) => {
    const card = head.closest<HTMLElement>('.food');
    keepInPlace.current = card ? { card, top: head.getBoundingClientRect().top } : null;
    setOpenKey((k) => (k === key ? null : key));
  };
  useLayoutEffect(() => {
    const k = keepInPlace.current;
    keepInPlace.current = null;
    if (!k || !k.card.isConnected) return;
    const moved = k.card.getBoundingClientRect().top - k.top;
    if (Math.abs(moved) > 1) window.scrollBy(0, moved);
  }, [openKey]);

  /** 그 음식을 펼치고 화면 위쪽으로 데려온다 (새로 추가한 음식, 저장할 때 고쳐야 하는 음식) */
  const revealFood = (key: string) => {
    keepInPlace.current = null;
    setOpenKey(key);
    requestAnimationFrame(() => {
      const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      document.getElementById(`food-${key}`)?.scrollIntoView({ block: 'start', behavior: calm ? 'auto' : 'smooth' });
    });
  };

  const addFood = () => {
    const d = emptyDraft();
    setDrafts((p) => [...p, d]);
    revealFood(d.key);
  };

  const removeFood = (key: string) => {
    setDrafts((p) => p.filter((x) => x.key !== key));
    setOpenKey((k) => (k === key ? null : k));
  };

  /**
   * 사진 찍기: 앱 안 카메라를 쓸 수 있으면 그 화면으로, 아니면 바로 기기의 기본 카메라 앱을 연다.
   * 기본 카메라는 누른 그 순간(사용자 동작 안)에 열어야 브라우저가 막지 않는다.
   */
  const nativeCameraOnly = cameraFailed || !inAppCameraSupported();
  const openCamera = () => {
    if (nativeCameraOnly) return nativeCamInput.current?.click();
    resetEntry();
    setStage('camera');
  };

  /** 사진 1~2장을 한 번의 분석으로 보낸다 (2장이어도 하루 한도는 1회) */
  const runAnalysis = useCallback(
    async (blobs: Blob[]) => {
      setAnalysisError(null);
      setJob(null);
      setVerifying(false);
      setSlow(false);
      setStage('analyzing');
      const ctrl = new AbortController();
      pollAbort.current = ctrl;
      const slowTimer = setTimeout(() => setSlow(true), SLOW_AFTER_MS);
      // 연결이 잠깐 끊기거나 서버가 붐비는 것은 화면에 내보내지 않고 이어서 다시 묻는다 (같은 사진을 다시 보내도 같은 작업이 온다)
      const ask = (path: string, opts: { method?: string; form?: FormData } = {}) =>
        patient(() => api<{ job: AnalysisJob }>(path, { ...opts, signal: ctrl.signal }), { signal: ctrl.signal });
      try {
        const form = new FormData();
        blobs.forEach((blob, i) => form.append('images', blob, `meal-${i + 1}.jpg`));
        // wait: 분석이 그 안에 끝나면 결과가 이 응답에 바로 담겨 온다 (상태 조회 왕복을 줄인다)
        let { job: j } = await ask('/meals/analyze?wait=10', { method: 'POST', form });
        jobIdRef.current = j.id;
        setJob(j);
        while (!FINAL.has(j.status)) {
          if (j.status === 'needs_closeup') {
            // 읽은 숫자가 갈렸다: 서버가 알려 준 표 영역만 원본에서 잘라 올린다. 자르지 못하면 사진 없이 → 서버가 그때까지의 값으로 끝낸다
            setVerifying(true);
            const closeup = new FormData();
            const original = originalsRef.current[j.closeup?.image ?? 0];
            if (original && j.closeup) {
              const cropped = await cropFile(original, j.closeup.bbox).catch(() => null);
              if (cropped) closeup.append('image', cropped, 'label.jpg');
            }
            const id = j.id;
            // 이미 받은 뒤에 응답만 끊겼으면 409 가 온다 → 상태를 물으면 이어진다
            ({ job: j } = await ask(`/meals/analyze/${id}/closeup`, { method: 'POST', form: closeup }).catch((err: unknown) => {
              if (err instanceof ApiError && err.code === 'CLOSEUP_NOT_EXPECTED') return ask(`/meals/analyze/${id}?wait=10`);
              throw err;
            }));
          } else {
            ({ job: j } = await ask(`/meals/analyze/${j.id}?wait=10`));
          }
          setJob(j);
        }
        jobIdRef.current = null; // 끝난 작업은 취소할 필요 없음
        if (j.status === 'succeeded' && j.result) {
          if (!j.result.is_food || j.result.items.length === 0) {
            setAnalysisError('사진에서 음식이나 영양성분표를 찾지 못했어요. 다른 사진을 쓰거나 직접 입력해 주세요.');
            return;
          }
          setSource('ai');
          const found = j.result.items.map(draftFromAnalysis);
          const [only, ...others] = found;
          setDrafts(found);
          // 음식이 하나면 바로 고칠 수 있게 펼쳐 두고, 여럿이면 접어서 무엇이 잡혔는지부터 보여 준다
          setOpenKey(only && others.length === 0 ? only.key : null);
          dropImages(); // 분석과 확인이 끝난 사진은 더 이상 들고 있지 않는다
          setStage('review');
        } else {
          setAnalysisError(j.error?.message ?? '사진을 분석하지 못했어요. 직접 입력해 주세요.');
        }
      } catch (err) {
        if ((err as Error).name === 'AbortError') return;
        setAnalysisError(errorMessage(err));
      } finally {
        clearTimeout(slowTimer);
      }
    },
    [dropImages],
  );

  const acceptImages = useCallback(
    async (raws: Blob[]) => {
      try {
        const sent = await Promise.all(raws.map((raw) => (raw.type === 'image/jpeg' && raw.size < SEND_AS_IS_BYTES ? raw : resizeFile(raw))));
        imagesRef.current = sent;
        originalsRef.current = raws;
        setPreviewUrls(sent.map((blob) => URL.createObjectURL(blob)));
        await runAnalysis(sent);
      } catch {
        setAnalysisError('사진을 읽지 못했어요. 다른 사진을 골라 주세요.');
        setStage('analyzing');
      }
    },
    [runAnalysis],
  );

  /** 앨범에서는 2장까지, 카메라는 1장 */
  const onFileChosen = (ev: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(ev.target.files ?? []);
    ev.target.value = ''; // 같은 파일 다시 선택 가능 + 참조 해제
    if (files.length === 0) return;
    if (files.length > MAX_PHOTOS) toast(`사진은 ${MAX_PHOTOS}장까지 올릴 수 있어요`);
    resetEntry();
    void acceptImages(files.slice(0, MAX_PHOTOS));
  };

  const onCameraFallback = useCallback(() => setCameraFailed(true), []);
  const onCaptured = useCallback(
    (jpeg: Blob) => {
      void acceptImages([jpeg]);
    },
    [acceptImages],
  );

  const cancelAnalysis = async () => {
    pollAbort.current?.abort();
    const id = jobIdRef.current;
    jobIdRef.current = null;
    if (id) await api(`/meals/analyze/${id}`, { method: 'DELETE' }).catch(() => undefined);
    backToChoose();
  };

  /** 먼저 나온 결과를 바로 본다 (기다리던 요청이 곧 그 결과로 끝난다) */
  const skipWait = () => {
    if (!job) return;
    setJob({ ...job, skippable: false });
    void api(`/meals/analyze/${job.id}/skip`, { method: 'POST' }).catch(() => undefined);
  };

  const save = async () => {
    setTried(true);
    setSaveError(null);
    const bad = drafts.find((d) => evaluateDraft(d).error);
    if (bad) {
      revealFood(bad.key); // 접혀 있으면 어디가 틀렸는지 보이지 않는다
      return setSaveError(evaluateDraft(bad).error);
    }
    if (!isValidTime(time)) return setSaveError('먹은 시각을 입력해 주세요.');
    setSaving(true);
    try {
      const res = await api<{ merged: boolean }>('/meals', {
        method: 'POST',
        body: {
          eaten_at: kstIso(date, time),
          meal_slot: slot,
          source,
          analysis_job_id: source === 'ai' ? job?.id : undefined,
          items: drafts.map((d) => draftToPayload(d, source)),
        },
      });
      changed();
      // 같은 시각의 식사가 이미 있으면 새 칸을 만들지 않고 그 칸에 붙는다
      toast(res.merged ? '같은 시각의 식사에 합쳐 저장했어요' : '식사를 저장했어요');
      if (fromDayPage) navigate(`/fit/day/${date}`, { replace: true });
      else backToChoose(); // 방금 저장한 것이 섭취 합계와 목록에 바로 보인다
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const dateLabel = date === today ? '오늘' : formatDateLong(date);

  return (
    <>
      {/* 사진을 찍거나 먹은 것을 고치는 중에는 옆으로 밀어도 탭이 넘어가지 않는다 (입력하던 것이 사라지지 않게) */}
      <div className="page__head" data-swipe-lock={stage === 'choose' ? undefined : 'true'}>
        {stage !== 'choose' ? (
          <IconButton label="식단으로 돌아가기" onClick={() => (stage === 'analyzing' ? void cancelAnalysis() : backToChoose())}>
            <IconChevronLeft />
          </IconButton>
        ) : fromDayPage ? (
          <Link to={`/fit/day/${date}`} className="icon-btn" aria-label="그날 기록으로 돌아가기">
            <IconChevronLeft />
          </Link>
        ) : null}
        <div className="grow">
          <h1>{stage === 'choose' ? '식단' : '식사 기록'}</h1>
          <p className="small sub">{dateLabel}</p>
        </div>
      </div>

      {/* 앨범 선택 (capture 없음 → 카메라 앱을 열지 않음) */}
      <input ref={albumInput} type="file" accept="image/*" multiple hidden onChange={onFileChosen} />
      {/* 기기의 기본 카메라 앱 */}
      <input ref={nativeCamInput} type="file" accept="image/*" capture="environment" hidden onChange={onFileChosen} />

      {stage === 'choose' && (
        <div className="stack">
          {day.error && <ErrorNotice message={day.error} onRetry={day.reload} />}
          {day.loading && <Loading />}
          {day.data && (
            <div className={day.stale ? 'is-stale' : undefined}>
              <IntakeCard totals={day.data.totals} targets={day.data.targets} title={date === today ? '오늘 섭취' : '섭취'} />
            </div>
          )}

          <div className="capture" aria-label="식사 기록하기">
            <button type="button" className="capture__main" onClick={openCamera}>
              <IconCamera size={32} />
              <span>
                <strong>사진 찍기</strong>
                <span className="capture__desc">음식이나 영양성분표를 찍으면 칼로리와 탄단지를 적어 드려요</span>
              </span>
            </button>
            <div className="grid-2">
              <button type="button" className="capture__sub" onClick={() => albumInput.current?.click()}>
                <IconImage size={22} />
                앨범에서 고르기
              </button>
              <button type="button" className="capture__sub" onClick={startManual}>
                <IconEdit size={22} />
                직접 입력
              </button>
            </div>
          </div>

          {day.data && (
            <section className="stack stack--tight" aria-label="먹은 것">
              <h2>{date === today ? '오늘 먹은 것' : '먹은 것'}</h2>
              {day.data.meals.length === 0 ? (
                <Card>
                  <EmptyState title="아직 기록한 식사가 없어요">위의 사진 찍기로 첫 끼니를 기록해 보세요.</EmptyState>
                </Card>
              ) : (
                day.data.meals.map((m) => <MealCard key={m.id} meal={m} date={date} onEditItem={setEditing} />)
              )}
            </section>
          )}
        </div>
      )}

      {stage === 'camera' && (
        <div className="stack">
          <InAppCamera onCapture={onCaptured} onFallback={onCameraFallback} />
          {cameraFailed && (
            <div className="stack">
              <Button variant="primary" block onClick={() => nativeCamInput.current?.click()}>
                기본 카메라로 찍기
              </Button>
              <Button block onClick={() => albumInput.current?.click()}>
                앨범에서 고르기
              </Button>
              <p className="small sub">기본 카메라 앱은 기기 설정에 따라 셔터음이 나거나 사진이 갤러리에 남을 수 있어요.</p>
            </div>
          )}
        </div>
      )}

      {stage === 'analyzing' && (
        <div className="stack">
          {previewUrls.length > 0 && (
            <div className={previewUrls.length > 1 ? 'preview-row' : undefined}>
              {previewUrls.map((url, i) => (
                <img key={url} className="preview" src={url} alt={previewUrls.length > 1 ? `분석할 사진 ${i + 1}` : '분석할 사진'} />
              ))}
            </div>
          )}
          {!analysisError ? (
            <div className="card">
              <div className="split">
                <div className="cluster" role="status">
                  <span className="spinner" aria-hidden="true" />
                  <strong>
                    {job?.status === 'queued' && job.queue_position && job.queue_position > 1
                      ? `분석을 기다리는 중 (${job.queue_position}번째)`
                      : verifying
                        ? '숫자를 한 번 더 확인하는 중'
                        : job?.skippable
                          ? '더 정확한 결과를 기다리는 중'
                          : slow
                            ? '조금 더 걸리고 있어요'
                            : '사진을 분석하는 중'}
                  </strong>
                </div>
                <Button size="sm" onClick={cancelAnalysis}>
                  취소
                </Button>
              </div>
              {job?.skippable && (
                <Button variant="primary" block onClick={skipWait}>
                  바로 보기
                </Button>
              )}
              <p className="small sub">사진은 분석하려고 외부 AI(OpenAI, Anthropic, Google, NVIDIA)에 보내고, 서버에는 저장하지 않아요.</p>
            </div>
          ) : (
            <div className="stack">
              <p className="notice notice--error" role="alert">
                {analysisError}
              </p>
              <div className="grid-2">
                <Button onClick={() => (imagesRef.current.length > 0 ? void runAnalysis(imagesRef.current) : backToChoose())}>다시 분석</Button>
                <Button variant="primary" onClick={startManual}>
                  직접 입력
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {stage === 'review' && (
        <div className="stack">
          <div className="grid-2">
            <Field label="먹은 시각">
              <input className="input" type="time" value={time} onChange={(e) => onTimeChange(e.target.value)} />
            </Field>
            <Field label="끼니">
              <select
                className="input slot-select"
                data-slot={slot}
                value={slot}
                onChange={(e) => {
                  setSlot(e.target.value as MealSlot);
                  setSlotTouched(true);
                }}
              >
                {SLOTS.map((s) => (
                  <option key={s} value={s}>
                    {SLOT_LABEL[s]}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <section className="stack stack--tight" aria-label="음식">
            <div className="split">
              <h2>음식 {drafts.length}개</h2>
              {drafts.length > 1 && <span className="small sub">음식을 누르면 고칠 수 있어요</span>}
            </div>
            <ol className="foods">
              {drafts.map((d, i) => (
                <FoodCard
                  key={d.key}
                  index={i}
                  draft={d}
                  open={openKey === d.key}
                  showError={tried}
                  onToggle={(head) => toggleFood(d.key, head)}
                  onChange={(next) => setDrafts((prev) => prev.map((x) => (x.key === d.key ? next : x)))}
                  onRemove={drafts.length > 1 ? () => removeFood(d.key) : undefined}
                />
              ))}
            </ol>
            <Button onClick={addFood}>
              <IconPlus size={20} /> 음식 추가
            </Button>
          </section>
          <MealTotal title="이 끼니 합계" totals={draftTotals(drafts)} boxed />
          {saveError && (
            <p className="notice notice--error" role="alert">
              {saveError}
            </p>
          )}
          <Button variant="primary" block onClick={save} disabled={saving}>
            {saving ? '저장하는 중' : '저장'}
          </Button>
        </div>
      )}

      {editing && <EditItemSheet item={editing} onClose={() => setEditing(null)} />}
    </>
  );
}
