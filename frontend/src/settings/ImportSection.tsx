import { useState } from 'react';
import { api, errorMessage } from '../api/client';
import type { ImportResult } from '../api/types';
import { Button, Card, ConfirmButton, Row, Rows, useToast } from '../design';
import { clearLegacy, readLegacy } from './legacyImport';

/**
 * 기존 짠핏 데이터 가져오기. 같은 브라우저에 이전 데이터(jjanfit.v2)가 있을 때만 보인다.
 * 가져오기에 성공해 결과를 확인한 뒤에만 이 기기의 이전 데이터를 지울 수 있다.
 */
export function ImportSection() {
  const toast = useToast();
  const [legacy, setLegacy] = useState(readLegacy);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!legacy) return null;

  const run = async () => {
    setError(null);
    setBusy(true);
    try {
      setResult(await api<ImportResult>('/import/jjanfit', { method: 'POST', body: legacy.payload }));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const skipped = result ? result.skipped.future + result.skipped.invalid + result.skipped.duplicates + result.skipped.weights_existing : 0;

  return (
    <Card title="기존 짠핏 데이터 가져오기">
      <p className="small sub">
        이 브라우저에 예전 짠핏 기록이 남아 있어요. 수입·지출 {legacy.money}건, 운동 {legacy.workouts}건, 체중 {legacy.weights}건을 계정으로 옮길 수 있어요.
      </p>
      {!result && (
        <Button variant="primary" block disabled={busy} onClick={run}>
          {busy ? '가져오는 중' : '가져오기'}
        </Button>
      )}
      {error && (
        <p className="notice notice--error" role="alert">
          {error}
        </p>
      )}
      {result && (
        <div className="stack" role="status">
          <p style={{ fontWeight: 500 }}>{result.already_imported ? '이미 가져온 데이터예요. 새로 추가된 것은 없어요.' : '가져오기를 마쳤어요.'}</p>
          {!result.already_imported && (
            <Rows>
              <Row label="수입·지출" value={`${result.imported.records}건`} />
              <Row label="운동" value={`${result.imported.sessions}건`} />
              <Row label="체중" value={`${result.imported.weights}건`} />
              {skipped > 0 && <Row label="건너뜀" value={`${skipped}건`} />}
            </Rows>
          )}
          {skipped > 0 && (
            <p className="small sub">
              건너뛴 것: 이미 있는 기록 {result.skipped.duplicates}건, 같은 날 체중이 이미 있어 그대로 둔 것 {result.skipped.weights_existing}건, 미래 날짜{' '}
              {result.skipped.future}건, 값이 올바르지 않은 것 {result.skipped.invalid}건
            </p>
          )}
          <p className="small sub">옮긴 기록을 확인한 뒤에 이 기기에 남은 예전 데이터를 지워 주세요. 지우면 이 안내도 사라져요.</p>
          <ConfirmButton
            confirmLabel="한 번 더 누르면 이 기기의 예전 데이터를 지워요"
            onConfirm={() => {
              clearLegacy();
              setLegacy(null);
              toast('이 기기의 예전 데이터를 지웠어요');
            }}
          >
            이 기기의 예전 데이터 지우기
          </ConfirmButton>
        </div>
      )}
    </Card>
  );
}
