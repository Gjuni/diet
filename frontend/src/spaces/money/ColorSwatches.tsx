import { useEffect, useRef, useState } from 'react';
import { Button, IconPlus } from '../../design';
import { useTheme } from '../../design/theme';
import { CATEGORY_PALETTE, categoryColor, fitColors, forgetMyColor, myColors, pickColor, rememberMyColors } from './moneyUtil';

/**
 * 카테고리 색 고르기: 기본 6색 + 내가 추가한 색 + "+" (휴대폰의 색 고르기가 열린다).
 * 추가한 색을 고르면 제목 옆에 "이 색 삭제"가 나온다.
 */
export function ColorSwatches({ label, value, used, onChange }: { label: string; value: string | null; used: Array<string | null>; onChange: (color: string) => void }) {
  const { resolved } = useTheme();
  // 여는 동안 칸의 순서가 바뀌지 않게 처음 한 번만 정한다
  const [mine, setMine] = useState(() => myColors(used, value));
  const live = useRef<string | null>(null);
  const added = useRef(new Set<string>());
  const latest = useRef(mine);
  latest.current = mine;

  // 저장하지 않고 닫아도 추가한 색은 남는다
  useEffect(() => () => rememberMyColors(latest.current.filter((c) => added.current.has(c))), []);

  const show = (list: string[]) => {
    latest.current = list;
    setMine(list);
  };

  const add = (hex: string) => {
    const color = hex.toUpperCase();
    const next = pickColor(latest.current, live.current, color);
    live.current = next.live;
    if (next.live) added.current.add(next.live);
    show(fitColors(next.list, used, color));
    onChange(color);
  };

  const remove = (color: string) => {
    forgetMyColor(color);
    added.current.delete(color);
    live.current = null;
    show(latest.current.filter((c) => c !== color));
    // 지운 색을 쓰던 이 카테고리는 아직 쓰지 않은 기본색으로
    const taken = used.map((c) => c?.toUpperCase());
    onChange(CATEGORY_PALETTE.find((c) => !taken.includes(c)) ?? CATEGORY_PALETTE[0]);
  };

  const swatch = (c: string, name: string) => (
    <button
      key={c}
      type="button"
      role="radio"
      className="swatch"
      aria-checked={value === c}
      aria-label={name}
      style={{ ['--dot' as string]: categoryColor(c, resolved) }}
      onClick={() => onChange(c)}
    />
  );

  return (
    <div className="field">
      <div className="split swatches__head">
        <span className="field__label" id="color-label">
          {label}
        </span>
        {value !== null && mine.includes(value) && (
          <Button variant="ghost" size="sm" onClick={() => remove(value)}>
            이 색 삭제
          </Button>
        )}
      </div>
      <div className="swatches">
        <div className="swatches__list" role="radiogroup" aria-labelledby="color-label">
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
    </div>
  );
}
