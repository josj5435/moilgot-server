import ExcelJS from 'exceljs';
import type { Pool, PoolClient } from 'pg';

export type ReportCandidate = {
  address: string; address_detail: string | null; place_name: string | null;
  recommendation_reason: string | null; latitude: string; longitude: string; kakao_place_id: string | null;
  is_anonymous: boolean; display_recommender_name: string; candidate_created_at: Date | string;
  rank: number; up_count: number; down_count: number; is_selected: boolean;
  up_voter_names: string[]; down_voter_names: string[];
};
export type ReportSnapshot = {
  id: string; room_id: string; room_title: string; invite_code: string; room_reason: string | null;
  anonymity_policy: string; participant_auth_level: string; vote_visibility: 'PUBLIC' | 'PRIVATE'; suggestion_limit: number;
  room_created_at: Date; expires_at: Date; finalized_at: Date; access_expires_at: Date;
  participant_count: number; voter_count: number; candidate_count: number;
  total_up_count: number; total_down_count: number; delivery_email: string; candidate_rows: ReportCandidate[];
};

export async function readReport(pool: Pool | PoolClient, resultId: string): Promise<ReportSnapshot | undefined> {
  return (await pool.query<ReportSnapshot>(`SELECT r.*,
    (SELECT coalesce(json_agg(c ORDER BY c.display_order),'[]'::json)
      FROM result_candidates c WHERE c.result_id=r.id) AS candidate_rows
    FROM room_results r WHERE r.id=$1 AND r.access_expires_at>clock_timestamp()`, [resultId])).rows[0];
}

export function resultMapUrl(candidate: ReportCandidate) {
  const destination = `${encodeURIComponent(candidate.place_name || candidate.address)},${Number(candidate.latitude)},${Number(candidate.longitude)}`;
  return `https://map.kakao.com/link/map/${candidate.kakao_place_id || destination}`;
}
const kstDate = (value: Date | string) => new Date(new Date(value).getTime() + 9 * 3600000);
export function formatResultDate(value: Date | string) {
  return `${kstDate(value).toISOString().slice(0, 19).replace('T', ' ')} (KST)`;
}
export function reportFilename(result: ReportSnapshot) {
  return `meeting-result_${result.invite_code}_${kstDate(result.expires_at).toISOString().slice(0, 10).replaceAll('-', '')}.xlsx`;
}

const tableBorder: Partial<ExcelJS.Borders> = {
  top: { style: 'thin', color: { argb: 'FFBCC9B5' } },
  bottom: { style: 'thin', color: { argb: 'FFBCC9B5' } },
  left: { style: 'thin', color: { argb: 'FFBCC9B5' } },
  right: { style: 'thin', color: { argb: 'FFBCC9B5' } },
};

function styleHeader(row: ExcelJS.Row) {
  row.height = 30;
  for (let column = 1; column <= row.worksheet.columnCount; column++) {
    const cell = row.getCell(column);
    cell.font = { name: '맑은 고딕', size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF496633' } };
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    cell.border = tableBorder;
  }
}
function styleDataRow(row: ExcelJS.Row, selected = false) {
  let lines = 1;
  // Include optional values even when the last cell in a row is empty.
  for (let column = 1; column <= row.worksheet.columnCount; column++) {
    const cell = row.getCell(column);
    const width = row.worksheet.getColumn(cell.col).width ?? 20;
    const display = cell.value instanceof Date ? `${cell.value.toISOString().slice(0, 16).replace('T', ' ')} (KST)` : cell.text;
    const count = String(display).split('\n').reduce((sum, line) =>
      sum + Math.max(1, Math.ceil([...line].reduce((size, character) => size + (character.charCodeAt(0) > 255 ? 2 : 1), 0) / Math.max(1, width - 2))), 0);
    lines = Math.max(lines, count);
    cell.font = { name: '맑은 고딕', size: 11, color: { argb: 'FF22312B' } };
    cell.alignment = { vertical: 'top', wrapText: true, horizontal: typeof cell.value === 'number' ? 'right' : 'left' };
    cell.border = tableBorder;
    if (selected || row.number % 2 === 0) cell.fill = { type: 'pattern', pattern: 'solid',
      fgColor: { argb: selected ? 'FFE8F0DF' : 'FFF5F7F1' } };
    if (typeof cell.value === 'number') cell.numFmt = '#,##0';
    if (cell.value instanceof Date) cell.numFmt = 'yyyy-mm-dd hh:mm" (KST)"';
    if (cell.type === ExcelJS.ValueType.Hyperlink) cell.font = { ...cell.font, color: { argb: 'FF325F85' }, underline: true };
  }
  row.height = Math.min(409, Math.max(30, lines * 17 + 10));
}

function candidateSheet(workbook: ExcelJS.Workbook, name: string, candidates: ReportCandidate[], ranked: boolean) {
  const sheet = workbook.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1, xSplit: ranked ? 2 : 1, showGridLines: false }], properties: { defaultRowHeight: 30 } });
  sheet.columns = [
    ...(ranked ? [{ header: '순위', key: 'rank', width: 8 }] : []),
    { header: '장소 이름', key: 'name', width: 26 }, { header: '주소', key: 'address', width: 42 },
    { header: '상세 주소', key: 'detail', width: 22 }, { header: '추천 이유', key: 'reason', width: 100 },
    { header: '추천인', key: 'recommender', width: 22 },
    { header: '추천수', key: 'up', width: 10 }, { header: '비추천수', key: 'down', width: 10 },
    ...(ranked ? [{ header: '선정 여부', key: 'selected', width: 14 }] : []),
    { header: '등록 시각 (KST)', key: 'created', width: 28 }, { header: '카카오맵 링크', key: 'map', width: 20 },
  ];
  styleHeader(sheet.getRow(1));
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(1, candidates.length + 1), column: sheet.columnCount } };
  for (const candidate of candidates) {
    // User input stays a string; never turn values beginning with '=' into formulas.
    const row = sheet.addRow({ rank: candidate.rank, name: candidate.place_name, address: candidate.address,
      detail: candidate.address_detail, reason: candidate.recommendation_reason,
      recommender: candidate.is_anonymous ? '익명' : candidate.display_recommender_name,
      up: candidate.up_count, down: candidate.down_count, selected: candidate.is_selected ? '선정' : '',
      created: kstDate(candidate.candidate_created_at), map: { text: '카카오맵 보기', hyperlink: resultMapUrl(candidate) } });
    styleDataRow(row, ranked && candidate.is_selected);
  }
  sheet.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 };
  sheet.pageSetup.printTitlesRow = '1:1';
}

export async function buildReport(result: ReportSnapshot): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = '모일곳';
  workbook.created = result.finalized_at;
  workbook.modified = result.finalized_at;
  const ranked = result.total_up_count > 0;
  if (ranked) {
    const sheet = workbook.addWorksheet('모임 요약', { views: [{ state: 'frozen', ySplit: 4, showGridLines: false }] });
    sheet.columns = [{ width: 24 }, { width: 104 }];
    sheet.mergeCells('A1:B1'); sheet.getCell('A1').value = '모일곳 · 모임 결과';
    sheet.getCell('A1').font = { name: '맑은 고딕', size: 17, bold: true, color: { argb: 'FF254830' } }; sheet.getRow(1).height = 42;
    sheet.mergeCells('A2:B2'); sheet.getCell('A2').value = '마감 시 확정한 결과입니다. 모든 시각은 한국 표준시(KST)입니다.';
    sheet.getCell('A2').font = { name: '맑은 고딕', size: 11, color: { argb: 'FF69745E' } }; sheet.getRow(2).height = 26;
    sheet.addRow([]); styleHeader(sheet.addRow(['항목', '값']));
    const values: [string, string | number | Date | null][] = [
      ['방 이름', result.room_title], ['초대 코드', result.invite_code], ['개최 이유', result.room_reason],
      ['생성 시각', kstDate(result.room_created_at)], ['마감 시각', kstDate(result.expires_at)], ['확정 시각', kstDate(result.finalized_at)],
      ['추천인 익명화', ({ REQUIRED: '의무', OPTIONAL: '선택', DISABLED: '불가능' } as Record<string, string>)[result.anonymity_policy]],
      ['참여자 인증 수준', result.participant_auth_level === 'STRICT' ? '엄격' : '관대'],
      ['투표자 공개', result.vote_visibility === 'PUBLIC' ? '공개' : '비공개'],
      ['1인당 현재 등록 제한', result.suggestion_limit], ['참여자 수', result.participant_count], ['투표 참여자 수', result.voter_count],
      ['후보 수', result.candidate_count], ['전체 추천수', result.total_up_count], ['전체 비추천수', result.total_down_count],
      ['선정 규칙', '추천수가 가장 높은 장소를 선정합니다. 동률이면 공동 선정하며 비추천수는 선정에 반영하지 않습니다.'],
    ];
    for (const value of values) styleDataRow(sheet.addRow(value));
  }
  candidateSheet(workbook, '장소별 결과', result.candidate_rows, ranked);
  if (ranked) candidateSheet(workbook, '선정 장소', result.candidate_rows.filter((candidate) => candidate.is_selected), true);
  if (result.vote_visibility === 'PUBLIC') {
    const sheet = workbook.addWorksheet('투표자 목록', { views: [{ state: 'frozen', ySplit: 1, showGridLines: false }] });
    sheet.columns = [
      { header: '장소 이름', key: 'name', width: 30 }, { header: '주소', key: 'address', width: 48 },
      { header: '투표 구분', key: 'vote', width: 14 }, { header: '투표자 닉네임', key: 'nickname', width: 28 },
    ];
    styleHeader(sheet.getRow(1));
    for (const candidate of result.candidate_rows) {
      for (const [vote, names] of [['추천', candidate.up_voter_names], ['비추천', candidate.down_voter_names]] as const) {
        for (const nickname of names) styleDataRow(sheet.addRow({
          name: candidate.place_name || candidate.address, address: candidate.address, vote, nickname,
        }));
      }
    }
    sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: sheet.rowCount, column: 4 } };
    sheet.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 };
    sheet.pageSetup.printTitlesRow = '1:1';
  }
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
