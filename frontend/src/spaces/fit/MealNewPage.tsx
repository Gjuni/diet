import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api, errorMessage } from '../../api/client';
import type { AnalysisJob, MealSlot } from '../../api/types';
import { Button, Field, IconCamera, IconChevronLeft, IconEdit, IconImage, IconPlus, useToast } from '../../design';
import { MAX_UPLOAD_BYTES, SLOT_LABEL, SLOTS } from '../../lib/constants';
import { formatDateLong, isValidDate, isValidTime, kstIso, mealSlotForHour } from '../../lib/date';
import { resizeFile } from '../../lib/image';
import { useServerTime } from '../../time/ServerTime';
import { useFit } from './FitLayout';
import { InAppCamera } from './InAppCamera';
import { draftFromAnalysis, draftToPayload, emptyDraft, evaluateDraft, ItemEditor, type DraftItem } from './ItemEditor';

type Stage = 'choose' | 'camera' | 'analyzing' | 'review';
const FINAL = new Set(['succeeded', 'failed', 'canceled', 'expired']);

/**
 * 식사 기록: [무음 카메라 | 앨범 | 직접 입력] → (사진이면) 서버 분석 작업 → 결과 확인·수정 → 저장
 *  - 사진은 메모리에서만 다루고 기기에 저장하지 않는다. 화면을 떠나면 참조를 버린다.
 *  - 분석 중에 떠나면 서버에 취소를 보내 임시 이미지를 즉시 파기하게 한다.
 */
export function MealNewPage() {
  const { today, nowKst } = useServerTime();
  const { changed } = useFit();
  const toast = useToast();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const paramDate = params.get('date') ?? undefined;
  const date = isValidDate(paramDate) && paramDate <= today ? paramDate : today;

  const [stage, setStage] = useState<Stage>('choose');
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [job, setJob] = useState<AnalysisJob | null>(null);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [cameraFailed, setCameraFailed] = useState(false);
  const [drafts, setDrafts] = useState<DraftItem[]>([]);
  const [source, setSource] = useState<'ai' | 'manual'>('manual');
  const [time, setTime] = useState(() => (date === today ? nowKst().time : '12:00'));
  const [slot, setSlot] = useState<MealSlot>(() => mealSlotForHour(date === today ? nowKst().hour : 12));
  const [slotTouched, setSlotTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [tried, setTried] = useState(false);

  const imageRef = useRef<Blob | null>(null);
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
      imageRef.current = null;
    };
  }, []);
  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  const onTimeChange = (v: string) => {
    setTime(v);
    if (!slotTouched && isValidTime(v)) setSlot(mealSlotForHour(Number(v.slice(0, 2))));
  };

  const startManual = () => {
    setSource('manual');
    setDrafts([emptyDraft()]);
    setStage('review');
  };

  const runAnalysis = useCallback(async (blob: Blob) => {
    setAnalysisError(null);
    setJob(null);
    setStage('analyzing');
    const ctrl = new AbortController();
    pollAbort.current = ctrl;
    try {
      const form = new FormData();
      form.append('image', blob, 'meal.jpg');
      let { job: j } = await api<{ job: AnalysisJob }>('/meals/analyze', { method: 'POST', form, signal: ctrl.signal });
      jobIdRef.current = j.id;
      setJob(j);
      while (!FINAL.has(j.status)) {
        ({ job: j } = await api<{ job: AnalysisJob }>(`/meals/analyze/${j.id}?wait=10`, { signal: ctrl.signal }));
        setJob(j);
      }
      jobIdRef.current = null; // 끝난 작업은 취소할 필요 없음
      if (j.status === 'succeeded' && j.result) {
        if (!j.result.is_food || j.result.items.length === 0) {
          setAnalysisError('사진에서 음식을 찾지 못했어요. 다른 사진을 쓰거나 직접 입력해 주세요.');
          return;
        }
        setSource('ai');
        setDrafts(j.result.items.map(draftFromAnalysis));
        imageRef.current = null; // 분석이 끝난 사진은 더 이상 들고 있지 않는다
        setStage('review');
      } else {
        setAnalysisError(j.error?.message ?? '사진을 분석하지 못했어요. 직접 입력해 주세요.');
      }
    } catch (err) {
      if ((err as Error).name === 'AbortError') return;
      setAnalysisError(errorMessage(err));
    }
  }, []);

  const acceptImage = useCallback(
    async (raw: Blob) => {
      try {
        const jpeg = raw.type === 'image/jpeg' && raw.size < 1_500_000 ? raw : await resizeFile(raw);
        if (jpeg.size > MAX_UPLOAD_BYTES) {
          setAnalysisError('사진 용량이 10MB 를 넘어요. 더 작은 사진을 골라 주세요.');
          setStage('analyzing');
          return;
        }
        imageRef.current = jpeg;
        setPreviewUrl(URL.createObjectURL(jpeg));
        await runAnalysis(jpeg);
      } catch {
        setAnalysisError('사진을 읽지 못했어요. 다른 사진을 골라 주세요.');
        setStage('analyzing');
      }
    },
    [runAnalysis],
  );

  const onFileChosen = (ev: ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    ev.target.value = ''; // 같은 파일 다시 선택 가능 + 참조 해제
    if (file) void acceptImage(file);
  };

  const onCameraFallback = useCallback(() => setCameraFailed(true), []);
  const onCaptured = useCallback((jpeg: Blob) => void acceptImage(jpeg), [acceptImage]);

  const cancelAnalysis = async () => {
    pollAbort.current?.abort();
    const id = jobIdRef.current;
    jobIdRef.current = null;
    if (id) await api(`/meals/analyze/${id}`, { method: 'DELETE' }).catch(() => undefined);
    imageRef.current = null;
    setStage('choose');
  };

  const save = async () => {
    setTried(true);
    setSaveError(null);
    const bad = drafts.map(evaluateDraft).find((e) => e.error);
    if (bad) return setSaveError(bad.error);
    if (!isValidTime(time)) return setSaveError('먹은 시각을 입력해 주세요.');
    setSaving(true);
    try {
      await api('/meals', {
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
      toast('식사를 저장했어요');
      navigate(`/fit/day/${date}`, { replace: true });
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <div className="page__head">
        <Link to={`/fit/day/${date}`} className="icon-btn" aria-label="그날 기록으로 돌아가기">
          <IconChevronLeft />
        </Link>
        <div className="grow">
          <h1>식사 기록</h1>
          <p className="small sub">{date === today ? '오늘' : formatDateLong(date)}</p>
        </div>
      </div>

      {/* 앨범 선택 (capture 없음 → 카메라 앱을 열지 않음) */}
      <input ref={albumInput} type="file" accept="image/*" hidden onChange={onFileChosen} />
      {/* 앱 내 카메라를 못 쓸 때만: 기기 카메라 앱 */}
      <input ref={nativeCamInput} type="file" accept="image/*" capture="environment" hidden onChange={onFileChosen} />

      {stage === 'choose' && (
        <div className="stack">
          <button type="button" className="choice" onClick={() => setStage('camera')}>
            <IconCamera size={28} />
            <span>
              <strong>사진 찍기</strong>
              <span className="small sub">셔터음 없이 찍고, 갤러리에 남기지 않아요</span>
            </span>
          </button>
          <button type="button" className="choice" onClick={() => albumInput.current?.click()}>
            <IconImage size={28} />
            <span>
              <strong>앨범에서 고르기</strong>
              <span className="small sub">이미 찍어 둔 음식 사진</span>
            </span>
          </button>
          <button type="button" className="choice" onClick={startManual}>
            <IconEdit size={28} />
            <span>
              <strong>직접 입력</strong>
              <span className="small sub">사진 없이 이름과 영양값을 적어요</span>
            </span>
          </button>
        </div>
      )}

      {stage === 'camera' && (
        <div className="stack">
          <InAppCamera onCapture={onCaptured} onFallback={onCameraFallback} />
          {cameraFailed && (
            <div className="stack">
              <Button block onClick={() => albumInput.current?.click()}>
                앨범에서 고르기
              </Button>
              <Button block onClick={() => nativeCamInput.current?.click()}>
                기본 카메라 앱 쓰기
              </Button>
              <p className="small sub">기본 카메라 앱은 기기 설정에 따라 셔터음이 나거나 사진이 갤러리에 남을 수 있어요.</p>
            </div>
          )}
          <Button variant="ghost" onClick={() => setStage('choose')}>
            다른 방법 고르기
          </Button>
        </div>
      )}

      {stage === 'analyzing' && (
        <div className="stack">
          {previewUrl && <img className="preview" src={previewUrl} alt="분석할 음식 사진" />}
          {!analysisError ? (
            <div className="card">
              <div className="split">
                <div className="cluster" role="status">
                  <span className="spinner" aria-hidden="true" />
                  <strong>
                    {job?.status === 'queued' && job.queue_position && job.queue_position > 1
                      ? `분석을 기다리는 중 (${job.queue_position}번째)`
                      : '사진을 분석하는 중'}
                  </strong>
                </div>
                <Button size="sm" onClick={cancelAnalysis}>
                  취소
                </Button>
              </div>
              <p className="small sub">사진은 분석이 끝나면 서버에서 바로 지워요.</p>
            </div>
          ) : (
            <div className="stack">
              <p className="notice notice--error" role="alert">
                {analysisError}
              </p>
              <div className="grid-2">
                <Button onClick={() => (imageRef.current ? void runAnalysis(imageRef.current) : setStage('choose'))}>다시 분석</Button>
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
          {source === 'ai' && <p className="notice">AI 가 사진을 보고 추정한 값이에요. 이름, 먹은 양, 영양값을 확인하고 다르면 고쳐 주세요.</p>}
          <div className="grid-2">
            <Field label="먹은 시각">
              <input className="input" type="time" value={time} onChange={(e) => onTimeChange(e.target.value)} />
            </Field>
            <Field label="끼니">
              <select
                className="input"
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
          <div>
            {drafts.map((d, i) => (
              <ItemEditor
                key={d.key}
                index={i}
                draft={d}
                showError={tried}
                onChange={(next) => setDrafts((prev) => prev.map((x) => (x.key === d.key ? next : x)))}
                onRemove={drafts.length > 1 ? () => setDrafts((prev) => prev.filter((x) => x.key !== d.key)) : undefined}
              />
            ))}
          </div>
          <Button onClick={() => setDrafts((p) => [...p, emptyDraft()])}>
            <IconPlus size={20} /> 음식 추가
          </Button>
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
    </>
  );
}
