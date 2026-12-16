import { useState } from 'react';
import { Link } from 'react-router-dom';
import { IconChevronDown, IconEdit } from '../../design';
import { useRovingRadio } from '../../design/components/SegmentedControl';
import { useTheme } from '../../design/theme';
import { categoryColor, visibleCategories } from './moneyUtil';

/** 한 줄 5칸, 마지막 칸은 "더보기"(다 보이면 "편집") 자리. 접었을 때 두 줄, 키가 작은 화면에서는 한 줄 (숫자판의 0 이 가려지지 않게) */
const foldedCount = () => (window.innerHeight < 780 ? 4 : 9);

/** 지출·수입을 적을 때 카테고리 고르기: 옆으로 밀지 않고 한눈에 보인다. 많으면 자주 쓰는 것만 한두 줄로 두고 "더보기"로 편다 */
export function CategoryGrid({
  label,
  options,
  value,
  onChange,
  onEdit,
}: {
  label: string;
  options: Array<{ id: number; name: string; color: string | null; uses?: number }>;
  value: number | null;
  onChange: (id: number) => void;
  onEdit: () => void;
}) {
  const { resolved } = useTheme();
  const [open, setOpen] = useState(false);
  const [folded] = useState(foldedCount);
  const folds = options.length > folded;
  const shown = open ? options : visibleCategories(options, value, folded);
  const { refs, onKeyDown, tabStop } = useRovingRadio(
    shown.map((c) => ({ value: String(c.id), label: c.name })),
    String(value ?? ''),
    (v) => onChange(Number(v)),
  );

  return (
    <div className="cat-grid">
      <div className="cat-grid__list" role="radiogroup" aria-label={label} onKeyDown={onKeyDown}>
        {shown.map((c, i) => (
          <button
            key={c.id}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="radio"
            className="cat"
            aria-checked={c.id === value}
            tabIndex={String(c.id) === tabStop ? 0 : -1}
            onClick={() => {
              onChange(c.id);
              setOpen(false); // 고르면 접어서 금액이 다시 올라온다
            }}
          >
            <span className="avatar" style={{ ['--dot' as string]: categoryColor(c.color, resolved) }} aria-hidden="true">
              {[...c.name][0]}
            </span>
            <span className="cat__name">{c.name}</span>
          </button>
        ))}
      </div>
      {(open || !folds) && (
        <Link to="/money/settings" className="cat cat--tool" onClick={onEdit}>
          <span className="avatar">
            <IconEdit size={18} />
          </span>
          <span className="cat__name">편집</span>
        </Link>
      )}
      {folds && (
        <button type="button" className="cat cat--tool" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className="avatar">
            <IconChevronDown size={18} style={open ? { transform: 'rotate(180deg)' } : undefined} />
          </span>
          <span className="cat__name">{open ? '접기' : '더보기'}</span>
        </button>
      )}
    </div>
  );
}
