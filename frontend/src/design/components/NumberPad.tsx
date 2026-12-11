import { IconBackspace } from './Icons';

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '00', '0'] as const;

/**
 * 금액 입력용 숫자판. OS 키보드를 띄우지 않아 시트가 가려지지 않는다.
 * 값은 쓰는 쪽이 정수로 들고 있고, 여기서는 눌린 키만 알려 준다.
 */
export function NumberPad({ onDigits, onBackspace }: { onDigits: (digits: string) => void; onBackspace: () => void }) {
  return (
    <div className="numpad" role="group" aria-label="숫자판">
      {KEYS.map((k) => (
        <button key={k} type="button" className="numpad__key" onClick={() => onDigits(k)}>
          {k}
        </button>
      ))}
      <button type="button" className="numpad__key" onClick={onBackspace} aria-label="한 글자 지우기">
        <IconBackspace />
      </button>
    </div>
  );
}

/** 숫자판 입력을 정수 금액에 반영한다. 상한을 넘는 입력은 무시한다. */
export function appendDigits(current: number, digits: string, max: number): number {
  const next = Number(`${current === 0 ? '' : current}${digits}`);
  return Number.isSafeInteger(next) && next <= max ? next : current;
}

export function dropLastDigit(current: number): number {
  return Math.floor(current / 10);
}
