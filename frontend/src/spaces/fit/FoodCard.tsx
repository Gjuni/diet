import { IconChevronDown } from '../../design';
import { n0, n1 } from '../../lib/format';
import { evaluateDraft, ItemEditor, servingAmountText, type DraftItem } from './ItemEditor';

/**
 * 확인 화면의 음식 한 개 (사진 한 장에 음식이 여럿이어도 어느 것이 어느 것인지 헷갈리지 않게).
 *  - 머리: 번호 · 이름 · 먹은 양과 탄단지 · kcal. 접혀 있어도 그 음식이 무엇이고 얼마인지 보인다.
 *  - 머리를 누르면 그 음식의 편집 칸이 펼쳐진다. 펼친 음식의 머리는 스크롤해도 화면 위에 붙어 있어서
 *    긴 편집 칸을 내려가도 지금 고치는 음식이 무엇인지 놓치지 않는다. 값을 고치면 머리의 숫자가 바로 바뀐다.
 */
export function FoodCard({
  draft,
  index,
  open,
  onToggle,
  onChange,
  onRemove,
  showError,
}: {
  draft: DraftItem;
  index: number;
  open: boolean;
  /** head: 누른 머리 버튼 (펴고 접을 때 이 자리가 화면에서 움직이지 않게 맞추는 데 쓴다) */
  onToggle: (head: HTMLElement) => void;
  onChange: (next: DraftItem) => void;
  onRemove?: () => void;
  showError?: boolean;
}) {
  const e = evaluateDraft(draft);
  const n = e.nutrition;
  const name = draft.name.trim();
  const needsGrams = draft.unit === 'g' && !e.error && e.grams === null;
  /** 먹은 양: "250g" 또는 "1회 제공량 × 1" */
  const amount = e.serving ? servingAmountText(draft.servingName, e.serving.servings) : `${n1(e.grams)}g`;
  const bodyId = `food-body-${draft.key}`;

  const meta = n
    ? `${amount}, 탄 ${n1(n.carbs_g)} 단 ${n1(n.protein_g)} 지 ${n1(n.fat_g)}`
    : needsGrams
      ? '먹은 양을 적으면 합계에 들어가요'
      : showError
        ? e.error
        : name
          ? '입력값을 확인해 주세요'
          : '이름과 먹은 양을 적어 주세요';

  return (
    <li className="food" id={`food-${draft.key}`} data-open={open ? 'true' : undefined}>
      <h3 className="food__head">
        <button type="button" className="food__toggle" aria-expanded={open} aria-controls={open ? bodyId : undefined} onClick={(ev) => onToggle(ev.currentTarget)}>
          <span className="food__no" aria-hidden="true">
            {index + 1}
          </span>
          <span className="list-item__main">
            <span className={name ? 'food__name' : 'food__name food__name--empty'}>{name || '새 음식'}</span>
            <span className="list-item__meta">{meta}</span>
          </span>
          {n ? (
            <span className="list-item__value">
              {n0(n.kcal)}
              <span className="list-item__unit"> kcal</span>
            </span>
          ) : needsGrams ? (
            <span className="tag tag--warn">g 입력 필요</span>
          ) : showError ? (
            <span className="tag tag--warn">확인 필요</span>
          ) : null}
          <IconChevronDown size={20} className="food__chev" />
        </button>
      </h3>
      {open && (
        <div className="food__body" id={bodyId}>
          <ItemEditor draft={draft} index={index} showError={showError} onChange={onChange} onRemove={onRemove} />
        </div>
      )}
    </li>
  );
}
