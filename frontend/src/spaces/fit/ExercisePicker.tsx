import { useEffect, useRef, useState } from 'react';
import type { CatalogGroup, Exercise, WorkoutCategory } from '../../api/types';
import { Chips, IconButton, IconChevronLeft, IconClose, IconPlus, IconSearch } from '../../design';
import { formatDateKo } from '../../lib/date';
import { findExerciseByName, matchScore, MEASURE_LABEL, normalizeName, suggestExercises } from './workoutUtil';

const ALL = '전체';

/**
 * 화면에 실제로 보이는 영역(키보드를 뺀 부분). 키보드가 올라오면 높이가 줄고, 브라우저가 화면을 밀어 올리면 top 이 바뀐다.
 * 찾기 화면을 이 영역에 딱 맞춰 두면 키보드가 무엇도 가리지 않고, 화면이 밀려 보이지도 않는다.
 */
function useVisibleBox(active: boolean): { top: number; height: number } | null {
  const [box, setBox] = useState<{ top: number; height: number } | null>(null);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!active || !vv) return setBox(null);
    const update = () => setBox({ top: vv.offsetTop, height: vv.height });
    update();
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
    };
  }, [active]);
  return box;
}

/**
 * 종목 검색 칸 (그날 한 운동 목록 바로 아래, 유산소 버튼 왼쪽에 둔다): 이름을 치면 예전에 했던 종목을 찾아 준다 (띄어쓰기 무시, 초성만 쳐도 된다).
 *  - 칸을 누르면 화면 전체를 덮는 찾기 화면이 된다: 입력 칸은 맨 위에 고정되고, 그 아래의 "찾은 종목"만 움직인다.
 *    뒤의 화면과 하단 탭은 가려져 있어, 키보드가 오르내리거나 목록 길이가 바뀌어도 따라 움직이지 않는다.
 *  - 이름을 몰라도 고를 수 있다: 부위(가슴·등·하체 …)를 누르면 그 부위의 내 종목과 추천 종목이 나온다.
 *    추천 종목은 고르는 순간 내 종목으로 만들어진다.
 *  - 같은 이름의 종목이 없으면 "새 종목으로 추가"가 나온다.
 */
export function ExercisePicker({
  categories,
  catalog,
  loggedIds,
  onPick,
  onPickPreset,
  onCreate,
}: {
  categories: WorkoutCategory[];
  /** 추천 종목 (부위별) */
  catalog: CatalogGroup[];
  /** 이날 이미 기록한 종목 */
  loggedIds: ReadonlySet<number>;
  onPick: (exercise: Exercise) => void;
  /** 아직 내 종목이 아닌 추천 종목을 골랐다 */
  onPickPreset: (name: string) => void;
  onCreate: (name: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [group, setGroup] = useState(ALL);
  const input = useRef<HTMLInputElement>(null);
  const box = useVisibleBox(open);

  // 찾는 동안에는 뒤의 화면이 스크롤되지 않게 잠근다
  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [open]);

  const name = query.trim();
  const inGroup = group !== ALL;
  const suggestions = suggestExercises(categories, query, 60).filter((s) => !inGroup || s.categoryName === group);
  // 추천 종목: 부위를 골랐거나 이름을 치는 중일 때, 아직 내 종목이 아닌 것만 보여 준다
  const presets =
    inGroup || name
      ? catalog
          .filter((g) => !inGroup || g.name === group)
          .flatMap((g) => g.items.filter((it) => it.owned_id === null && !findExerciseByName(categories, it.name)).map((it) => ({ ...it, group: g.name })))
          .filter((it) => matchScore(it.name, query) > 0)
      : [];
  // 자음·모음만 친 상태(초성 검색 중이거나 입력 도중)는 종목 이름이 아니므로 새로 만들지 않는다
  const canCreate =
    name !== '' && !/^[ㄱ-ㅎㅏ-ㅣ\s]+$/.test(name) && !findExerciseByName(categories, name) && !presets.some((p) => normalizeName(p.name) === normalizeName(name));
  const hasAny = categories.some((c) => c.exercises.length > 0);
  const nothing = suggestions.length === 0 && presets.length === 0;

  const done = () => {
    setQuery('');
    setGroup(ALL);
    setOpen(false);
    input.current?.blur();
  };
  const pickPreset = (presetName: string) => {
    done();
    onPickPreset(presetName);
  };
  const pick = (e: Exercise) => {
    done();
    onPick(e);
  };
  const create = () => {
    done();
    onCreate(name);
  };

  return (
    // 바깥 틀은 원래 자리를 지킨다 → 찾기 화면이 열려도 아래 내용이 당겨 올라오지 않는다
    <div className="picker">
      <div
        className={`picker__box${open ? ' picker__box--open' : ''}`}
        style={open && box ? { top: box.top, height: box.height } : undefined}
        role={open ? 'dialog' : undefined}
        aria-label={open ? '종목 찾기' : undefined}
      >
        <div className="picker__bar">
          {open && (
            <IconButton label="종목 찾기 닫기" onClick={done}>
              <IconChevronLeft />
            </IconButton>
          )}
          <div className="search grow">
            <IconSearch size={20} />
            <input
              ref={input}
              className="input"
              type="search"
              aria-label="종목 추가: 이름으로 찾기"
              // 닫혀 있을 때는 칸이 좁다(유산소 버튼과 한 줄) → 짧게 적는다
              placeholder={open ? '종목 이름을 적어 보세요' : '종목 검색'}
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="search"
              maxLength={30}
              value={query}
              onFocus={() => setOpen(true)}
              onChange={(e) => {
                setQuery(e.target.value);
                setOpen(true);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') done();
                if (e.key === 'Enter') {
                  e.preventDefault();
                  const first = suggestions[0];
                  // 찾은 종목이 있으면 맨 위 종목, 없으면 추천 종목, 하나도 없을 때만 새 종목
                  if (first) pick(first.exercise);
                  else if (presets[0]) pickPreset(presets[0].name);
                  else if (canCreate) create();
                }
              }}
            />
            {query && (
              <IconButton
                label="지우기"
                onClick={() => {
                  setQuery('');
                  input.current?.focus();
                }}
              >
                <IconClose size={20} />
              </IconButton>
            )}
          </div>
        </div>

        {open && (
          <div className="picker__panel">
            <div className="picker__groups">
              <Chips label="부위" scroll options={[ALL, ...catalog.map((g) => g.name)].map((g) => ({ value: g, label: g }))} value={group} onChange={setGroup} />
            </div>
            <p className="picker__head">{name ? '찾은 종목' : inGroup ? `${group} 종목` : hasAny ? '예전에 했던 종목' : '종목'}</p>
            {nothing && <p className="picker__empty">{name ? '같은 이름의 종목이 없어요.' : '아직 종목이 없어요. 이름을 적으면 새 종목으로 추가할 수 있어요.'}</p>}
            <ul className="list">
              {canCreate && nothing && (
                <li>
                  <button type="button" className="list-item picker__create" onClick={create}>
                    <IconPlus size={20} />
                    <span className="list-item__main">
                      <span className="list-item__title">'{name}' 새 종목으로 추가</span>
                    </span>
                  </button>
                </li>
              )}
              {suggestions.map(({ exercise: e, categoryName }) => (
                <li key={e.id}>
                  <button type="button" className="list-item" onClick={() => pick(e)}>
                    <span className="list-item__main">
                      <span className="list-item__title">{e.name}</span>
                      <span className="list-item__meta">
                        {categoryName}, {MEASURE_LABEL[e.measure]}
                        {e.last_date ? `, 마지막 ${formatDateKo(e.last_date, false)}` : ', 아직 기록 없음'}
                      </span>
                    </span>
                    {loggedIds.has(e.id) && <span className="tag tag--weak">이날 기록 있음</span>}
                  </button>
                </li>
              ))}
              {presets.map((p) => (
                <li key={`preset-${p.name}`}>
                  <button type="button" className="list-item" onClick={() => pickPreset(p.name)}>
                    <span className="list-item__main">
                      <span className="list-item__title">{p.name}</span>
                      <span className="list-item__meta">
                        {p.group}, {MEASURE_LABEL[p.measure]}
                      </span>
                    </span>
                    <span className="tag">추천</span>
                  </button>
                </li>
              ))}
              {canCreate && !nothing && (
                <li>
                  <button type="button" className="list-item picker__create" onClick={create}>
                    <IconPlus size={20} />
                    <span className="list-item__main">
                      <span className="list-item__title">'{name}' 새 종목으로 추가</span>
                    </span>
                  </button>
                </li>
              )}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}
