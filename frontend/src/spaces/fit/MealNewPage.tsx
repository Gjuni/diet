import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore, type ChangeEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api, errorMessage } from '../../api/client';
import { useApi } from '../../api/hooks';
import { paths } from '../../api/paths';
import type { DayResponse, MealItem, MealSlot } from '../../api/types';
import { useAuth } from '../../auth/AuthContext';
import { Button, Card, EmptyState, ErrorNotice, Field, IconButton, IconCamera, IconChevronLeft, IconEdit, IconImage, IconPlus, Loading, useToast } from '../../design';
import { SLOT_LABEL, SLOTS } from '../../lib/constants';
import { formatDateLong, isValidDate, isValidTime, kstIso, mealSlotForHour } from '../../lib/date';
import { useServerTime } from '../../time/ServerTime';
import { useFit } from './FitLayout';
import { InAppCamera } from './InAppCamera';
import { IntakeCard } from './IntakeCard';
import { FoodCard } from './FoodCard';
import { draftToPayload, draftTotals, emptyDraft, evaluateDraft, type DraftItem } from './ItemEditor';
import { EditItemSheet, MealCard, MealTotal } from './MealCard';
import { editMealSession, endMealSession, getMealSession, restoreMealSession, retryMealAnalysis, skipMealWait, startManualMeal, startMealAnalysis, subscribeMealSession, type MealEntry } from './mealSession';

type Stage = 'choose' | 'camera' | 'analyzing' | 'review';
/** 앨범에서 한 번에 고를 수 있는 사진 수 (음식 사진 + 영양성분처럼 같은 끼니의 사진). 촬영은 1장 */
const MAX_PHOTOS = 2;
const NO_DRAFTS: DraftItem[] = [];

/** 앱 안 카메라(getUserMedia)는 HTTPS(또는 localhost)에서만 쓸 수 있다 */
const inAppCameraSupported = () => window.isSecureContext && !!navigator.mediaDevices?.getUserMedia;

/**
 * 식단: 그날 먹은 것(섭취 합계)을 먼저 보여 주고, 바로 아래에서 사진 찍기 / 앨범 / 직접 입력으로 기록한다.
 *  기록 흐름: (사진이면) 서버 분석 작업 → 결과 확인·수정 → 저장. 음식 사진과 영양성분표 사진을 모두 읽는다.
 *  - 확인 화면: 음식마다 번호가 붙은 카드 하나. 접힌 카드는 이름·먹은 양·kcal 만 보이고, 누르면 그 음식만 펼쳐서 고친다.
 *  - 적고 있는 기록(분석 중인 사진, 확인·수정 중인 음식)은 화면 밖(mealSession)에 둔다: 다른 탭에 다녀와도 분석이 이어지고 적던 것이 그대로 있다.
 *    버리는 것은 "돌아가기"나 "취소"를 눌렀을 때, 저장했을 때뿐이다.
 *  - 사진은 메모리에서만 다루고 기기에 저장하지 않는다. 분석이 끝나면 참조를 버린다.
 *  - 읽은 숫자가 갈리면 서버가 표의 위치를 알려 준다 → 원본에서 그 영역만 잘라 한 번 더 올린다 (사용자는 아무것도 하지 않는다).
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

  // 적고 있는 기록: 이 사용자가 이 날짜에 적던 것이 있으면 이어서 보여 준다 (다른 날짜의 화면에서는 보이지 않는다)
  const { me } = useAuth();
  const userId = me?.user.id ?? '';
  useState(() => (userId ? restoreMealSession(userId) : undefined));
  const held = useSyncExternalStore(subscribeMealSession, getMealSession);
  const session = held && held.userId === userId && held.date === date ? held : null;
  const [cameraOpen, setCameraOpen] = useState(false);
  const stage: Stage = cameraOpen ? 'camera' : (session?.stage ?? 'choose');
  const { previewUrls = [], verifying = false, slow = false, job = null, error: analysisError = null, drafts = NO_DRAFTS, openKey = null, source = 'manual' } = session ?? {};
  const time = session?.time ?? '12:00';
  const slot: MealSlot = session?.slot ?? 'lunch';
  const [cameraFailed, setCameraFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [tried, setTried] = useState(false);

  const albumInput = useRef<HTMLInputElement>(null);
  const nativeCamInput = useRef<HTMLInputElement>(null);

  const setDrafts = (change: (prev: DraftItem[]) => DraftItem[]) => editMealSession((s) => ({ drafts: change(s.drafts) }));
  const setOpenKey = (change: string | null | ((prev: string | null) => string | null)) => editMealSession((s) => ({ openKey: typeof change === 'function' ? change(s.openKey) : change }));

  const onTimeChange = (v: string) => {
    editMealSession((s) => ({ time: v, ...(!s.slotTouched && isValidTime(v) ? { slot: mealSlotForHour(Number(v.slice(0, 2))) } : {}) }));
  };

  /** 새 기록을 시작할 때: 먹은 시각과 끼니를 지금 기준으로 맞춘다 */
  const newEntry = (): MealEntry => {
    const now = date === today ? nowKst() : null;
    setTried(false);
    setSaveError(null);
    return { userId, date, time: now ? now.time : '12:00', slot: mealSlotForHour(now ? now.hour : 12) };
  };

  /** 적던 것을 버리고 식단 화면으로 돌아간다 (분석 중이었으면 취소한다) */
  const backToChoose = () => {
    setCameraOpen(false);
    endMealSession();
  };

  const startManual = () => {
    setCameraOpen(false);
    startManualMeal(newEntry());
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
    setCameraOpen(true);
  };

  /** 사진 1~2장을 한 번의 분석으로 보낸다. 분석은 이 화면을 떠나도 이어진다 */
  const acceptImages = (raws: Blob[]) => {
    setCameraOpen(false);
    void startMealAnalysis(newEntry(), raws);
  };

  /** 앨범에서는 2장까지, 카메라는 1장 */
  const onFileChosen = (ev: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(ev.target.files ?? []);
    ev.target.value = ''; // 같은 파일 다시 선택 가능 + 참조 해제
    if (files.length === 0) return;
    if (files.length > MAX_PHOTOS) toast(`사진은 ${MAX_PHOTOS}장까지 올릴 수 있어요`);
    acceptImages(files.slice(0, MAX_PHOTOS));
  };

  const onCameraFallback = useCallback(() => setCameraFailed(true), []);
  // 카메라 화면이 다시 켜지지 않게 같은 함수를 넘긴다 (안에서는 늘 지금의 acceptImages 를 부른다)
  const accept = useRef(acceptImages);
  accept.current = acceptImages;
  const onCaptured = useCallback((jpeg: Blob) => accept.current([jpeg]), []);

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
          analysis_job_id: source === 'ai' ? (session?.jobId ?? undefined) : undefined,
          items: drafts.map((d) => draftToPayload(d, source)),
        },
      });
      changed();
      // 같은 시각의 식사가 이미 있으면 새 칸을 만들지 않고 그 칸에 붙는다
      toast(res.merged ? '같은 시각의 식사에 합쳐 저장했어요' : '식사를 저장했어요');
      backToChoose(); // 저장한 기록은 닫는다. 방금 저장한 것이 섭취 합계와 목록에 바로 보인다
      if (fromDayPage) navigate(`/fit/day/${date}`, { replace: true });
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
          <IconButton label="식단으로 돌아가기" onClick={backToChoose}>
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
                <Button size="sm" onClick={backToChoose}>
                  취소
                </Button>
              </div>
              {job?.skippable && (
                <Button variant="primary" block onClick={skipMealWait}>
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
                <Button onClick={retryMealAnalysis}>다시 분석</Button>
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
                onChange={(e) => editMealSession({ slot: e.target.value as MealSlot, slotTouched: true })}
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
