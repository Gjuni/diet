import { useState } from 'react';
import { Link } from 'react-router-dom';
import { IconChevronDown, IconEdit } from '../../design';
import { useRovingRadio } from '../../design/components/SegmentedControl';
import { useTheme } from '../../design/theme';
import { categoryColor, visibleCategories } from './moneyUtil';

/** 한 줄 5칸씩 두 줄(10칸). 다 들어가면 카테고리 9개 + "편집", 넘으면 앞 8개 + "편집" + "더보기" */
const ALL = 9;
const FOLDED = 8;

/** 지출·수입을 적을 때 카테고리 고르기: 옆으로 밀지 않고 한눈에 보인다. 두 줄만 두고 "더보기"로 편다. 순서는 카테고리 화면에서 정한다 */
export function CategoryGrid({
  label,
  options,
  value,
  onChange,
  onEdit,
}: {
  label: string;
  options: Array<{ id: number; name: string; color: string | null }>;
  value: number | null;
  onChange: (id: number) => void;
  onEdit: () => void;
}) {
  const { resolved } = useTheme();
  const [open, setOpen] = useState(false);
  const folds = options.length > ALL;
  const shown = open || !folds ? options : visibleCategories(options, value, FOLDED);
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
      <Link to="/money/settings" className="cat cat--tool" onClick={onEdit}>
        <span className="avatar">
          <IconEdit size={18} />
        </span>
        <span className="cat__name">편집</span>
      </Link>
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
