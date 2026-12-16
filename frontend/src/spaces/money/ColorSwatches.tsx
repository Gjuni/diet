import { useEffect, useRef, useState } from 'react';
import { IconPlus } from '../../design';
import { useTheme } from '../../design/theme';
import { CATEGORY_PALETTE, categoryColor, myColors, pickColor, rememberMyColors } from './moneyUtil';

/** 카테고리 색 고르기: 기본 6색 + 내가 추가한 색 + "+" (휴대폰의 색 고르기가 열린다) */
export function ColorSwatches({ value, used, onChange, labelledBy }: { value: string | null; used: Array<string | null>; onChange: (color: string) => void; labelledBy: string }) {
  const { resolved } = useTheme();
  // 여는 동안 칸의 순서가 바뀌지 않게 처음 한 번만 정한다
  const [mine, setMine] = useState(() => myColors(used, value));
  const live = useRef<string | null>(null);
  const before = useRef(mine);
  const latest = useRef(mine);
  latest.current = mine;

  // 저장하지 않고 닫아도 추가한 색은 남는다
  useEffect(() => () => rememberMyColors(latest.current.filter((c) => !before.current.includes(c))), []);

  const add = (hex: string) => {
    const color = hex.toUpperCase();
    const next = pickColor(latest.current, live.current, color);
    live.current = next.live;
    latest.current = next.list;
    setMine(next.list);
    onChange(color);
  };

  const swatch = (c: string, label: string) => (
    <button
      key={c}
      type="button"
      role="radio"
      className="swatch"
      aria-checked={value === c}
      aria-label={label}
      style={{ ['--dot' as string]: categoryColor(c, resolved) }}
      onClick={() => onChange(c)}
    />
  );

  return (
    <div className="swatches">
      <div className="swatches__list" role="radiogroup" aria-labelledby={labelledBy}>
        {CATEGORY_PALETTE.map((c, i) => swatch(c, `색 ${i + 1}`))}
        {mine.map((c, i) => swatch(c, `추가한 색 ${i + 1}`))}
      </div>
      {/* 아이폰은 코드로 여는 색 고르기가 막혀 있어, 투명한 입력 칸을 "+" 위에 그대로 얹어 직접 누르게 한다 */}
      <span className="swatch swatch--add">
        <IconPlus size={16} />
        <input
          type="color"
          aria-label="색 추가"
          value={(live.current ?? value ?? '#5AA9E6').toLowerCase()}
          onClick={() => {
            live.current = null;
          }}
          onChange={(e) => add(e.target.value)}
        />
      </span>
    </div>
  );
}
