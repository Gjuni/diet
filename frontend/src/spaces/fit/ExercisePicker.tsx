import { useEffect, useRef, useState } from 'react';
import type { Exercise, WorkoutCategory } from '../../api/types';
import { IconButton, IconClose, IconPlus, IconSearch } from '../../design';
import { formatDateKo } from '../../lib/date';
import { findExerciseByName, MEASURE_LABEL, suggestExercises } from './workoutUtil';

/**
 * 종목 추가 칸: 이름을 치면 예전에 했던 종목을 찾아 준다 (띄어쓰기 무시, 초성만 쳐도 된다).
 *  - 칸을 누르면 최근에 한 종목부터 보여 준다.
 *  - 같은 이름의 종목이 없으면 "새 종목으로 추가"가 나온다.
 */
export function ExercisePicker({
  categories,
  loggedIds,
  onPick,
  onCreate,
}: {
  categories: WorkoutCategory[];
  /** 이날 이미 기록한 종목 */
  loggedIds: ReadonlySet<number>;
  onPick: (exercise: Exercise) => void;
  onCreate: (name: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);

  // 바깥을 누르면 목록을 닫는다 (포커스가 빠질 때 닫으면, 목록의 항목을 누르는 순간 목록이 먼저 사라진다)
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open]);

  const name = query.trim();
  const suggestions = suggestExercises(categories, query);
  // 자음·모음만 친 상태(초성 검색 중이거나 입력 도중)는 종목 이름이 아니므로 새로 만들지 않는다
  const canCreate = name !== '' && !/^[ㄱ-ㅎㅏ-ㅣ\s]+$/.test(name) && !findExerciseByName(categories, name);
  const hasAny = categories.some((c) => c.exercises.length > 0);

  const done = () => {
    setQuery('');
    setOpen(false);
    input.current?.blur();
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
    <div className="picker" ref={box}>
      <div className="search">
        <IconSearch size={20} />
        <input
          ref={input}
          className="input"
          type="search"
          aria-label="종목 추가: 이름으로 찾기"
          placeholder="종목 추가: 이름을 적어 보세요"
          autoComplete="off"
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
              // 찾은 종목이 있으면 맨 위 종목, 하나도 없을 때만 새 종목
              if (first) pick(first.exercise);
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

      {open && (
        <div className="picker__panel">
          <p className="picker__head">{name ? '찾은 종목' : hasAny ? '예전에 했던 종목' : '종목'}</p>
          {suggestions.length === 0 && (
            <p className="picker__empty">{name ? '같은 이름의 종목이 없어요.' : '아직 종목이 없어요. 이름을 적으면 새 종목으로 추가할 수 있어요.'}</p>
          )}
          <ul className="list">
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
            {canCreate && (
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
  );
}
