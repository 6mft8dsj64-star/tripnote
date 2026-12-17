// 외교부(공공데이터포털) 여행경보 데이터를 받아 advisories-mofa.json 으로 저장해요 (GitHub Actions에서 실행).
// 출처: data.go.kr "외교부_국가·지역별 여행경보" (TravelAlarmService2/getTravelAlarmList2)
//        + "여행경보조정"(getTravelAlarmAdjustList2, 있으면)
//
// 이 컨테이너에서는 data.go.kr 접속이 막혀 있어 로컬에서 실제 호출 테스트는 안 돼요 → GitHub Actions(해외 서버)에서 돌아요.
// 대신 파싱/정규화 함수는 내보내서(export) 가짜 샘플로 자체 테스트해요(scripts/test-mofa.mjs).
//
// API 응답 필드명이 문서마다 조금씩 달라서, 키를 느슨하게(소문자·밑줄 제거) 맞춰 읽고,
// 처음 한 번은 받은 원본 항목의 키를 로그로 찍어 확인할 수 있게 했어요.
// 사이트는 이 스크립트가 만든 "정규화 JSON" 스키마만 보게 해서, API가 바뀌어도 화면 코드는 안 건드려요.
import fs from "node:fs";
import { fileURLToPath } from "node:url";

export const OUT = "advisories-mofa.json";
// data.go.kr은 Node에서 https 인증서 체인 문제로 연결이 실패할 때가 있어서 http도 차례로 시도해요.
const BASES = ["https://apis.data.go.kr/1262000", "http://apis.data.go.kr/1262000"];
const kstDay = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);

export const normKey = (k) => String(k).toLowerCase().replace(/[_\s]/g, "");
// 항목 하나(객체)에서 여러 후보 필드명 중 먼저 있는 값을 꺼내요 (대소문자·밑줄 무시)
export function pick(obj, ...cands) {
  const map = {};
  for (const [k, v] of Object.entries(obj)) map[normKey(k)] = v;
  for (const c of cands) { const v = map[normKey(c)]; if (v !== undefined && v !== null && String(v).trim() !== "") return String(v).trim(); }
  return "";
}

// 아주 작은 XML 파서(의존성 없이): <item>…</item> 블록들을 객체 배열로. (API가 JSON 대신 XML을 줄 때 대비)
export function parseItemsXML(xml) {
  const items = [];
  const re = /<item>([\s\S]*?)<\/item>/g; let m;
  while ((m = re.exec(xml))) {
    const o = {}; const inner = m[1];
    const fre = /<([A-Za-z0-9_]+)>([\s\S]*?)<\/\1>/g; let f;
    while ((f = fre.exec(inner))) o[f[1]] = f[2].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim();
    items.push(o);
  }
  const grab = (tag) => (xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`)) || [])[1]?.trim();
  return { items, resultCode: grab("resultCode"), resultMsg: grab("resultMsg"), totalCount: grab("totalCount") };
}

// JSON(표준 data.go.kr 모양) 또는 XML을 받아 { items, resultCode, resultMsg, totalCount } 로
export function parseBody(text) {
  const t = String(text).trim();
  if (t.startsWith("{") || t.startsWith("[")) {
    const j = JSON.parse(t);
    const resp = j.response || j;
    const header = resp.header || {};
    const body = resp.body || resp;
    let item = body?.items?.item ?? body?.items ?? body?.item ?? [];
    if (!Array.isArray(item)) item = item ? [item] : [];
    return { items: item, resultCode: header.resultCode ?? body.resultCode, resultMsg: header.resultMsg ?? body.resultMsg, totalCount: body.totalCount };
  }
  if (t.startsWith("<")) return parseItemsXML(t);
  throw new Error(`알 수 없는 응답 형식: ${t.slice(0, 120)}`);
}

// data.go.kr 정상코드: "0" · "00" · "0000" (모두 0) 또는 "NORMAL". 그 외("3","30" 등)는 오류.
export const okCode = (c) => c === undefined || c === null || /^0+$/.test(String(c).trim()) || /^NORMAL/i.test(String(c).trim());

// 경보 목록 원본 항목 배열 → 정규화 { countries, matched, latest }
export function normalizeAlarms(items) {
  const countries = {};
  let latest = "", matched = 0;
  for (const it of items) {
    const iso = pick(it, "country_iso_alp2", "countryisoalp2", "isoCode", "ctryIsoCd", "country_iso").toUpperCase();
    const lvl = Number(String(pick(it, "alarm_lvl", "alarmlvl", "almLvl", "dangerLevel", "level")).replace(/[^0-9]/g, ""));
    const region = pick(it, "region_ty", "regionty", "region", "remark", "area");
    const date = pick(it, "written_dt", "writtendt", "wrtDt", "regDt", "updt_dt").slice(0, 10);
    const krName = pick(it, "country_nm", "countrynm", "ctryNm");
    const enName = pick(it, "country_eng_nm", "countryengnm", "ctryEngNm");
    if (!iso || !(lvl >= 0)) continue;
    matched++;
    if (date && date > latest) latest = date;
    const special = /특별여행주의보|special/i.test(region);
    // region_ty 가 "전체/전역"이면 전국 공통단계(baseline). "일부"면 일부 지역만.
    const whole = /전체|전역|whole|entire|all|nation/i.test(region);
    const c = (countries[iso] ||= { kr: krName, en: enName, base: 0, max: 0, special: false, updated: "", regions: [] });
    if (krName && !c.kr) c.kr = krName;
    if (enName && !c.en) c.en = enName;
    if (lvl > c.max) c.max = lvl;
    if (whole && lvl > c.base) c.base = lvl; // 전국에 걸린 단계 중 최고 = 관광지 기준 단계
    if (special) c.special = true;
    if (date && date > c.updated) c.updated = date;
    if (lvl > 0 || region) c.regions.push({ lvl, region: region || "", date });
  }
  return { countries, matched, latest };
}

const causeOf = (e) => { const c = e?.cause; return c ? ` [cause: ${c.code || c.message || c}]` : ""; };

async function callApi(svcKey, path, extra = "") {
  const TRIES = 3; // 연결 타임아웃·리셋 등 일시적 실패는 백오프로 재시도
  let lastErr;
  for (let attempt = 1; attempt <= TRIES; attempt++) {
    for (const base of BASES) {
      const scheme = base.startsWith("https") ? "https" : "http";
      const url = `${base}/${path}?serviceKey=${svcKey}&numOfRows=400&pageNo=1&returnType=JSON${extra}`;
      try {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 20000); // 20초 (undici 기본 연결 타임아웃 10초보다 넉넉히)
        let r, text;
        try {
          r = await fetch(url, { headers: { "User-Agent": "tripnote-mofa-advisories", Accept: "application/json" }, signal: ac.signal });
          text = await r.text();
        } finally { clearTimeout(timer); }
        // data.go.kr 게이트웨이 오류(권한 없음·서비스 없음 등)는 HTTP 200으로도 와요 → 본문에서 직접 감지.
        const gwErr = /<errMsg>([^<]*)<\/errMsg>|"errMsg"\s*:\s*"([^"]*)"/.exec(text);
        const gwMsg = /<returnAuthMsg>([^<]*)<\/returnAuthMsg>|"returnAuthMsg"\s*:\s*"([^"]*)"/.exec(text);
        if (gwErr) throw new Error(`API 오류 ${(gwErr[1] || gwErr[2] || "").trim()}${gwMsg ? ` · ${(gwMsg[1] || gwMsg[2] || "").trim()}` : ""}`);
        if (!r.ok) throw new Error(`HTTP ${r.status} · ${text.slice(0, 160)}`);
        const parsed = parseBody(text);
        if (!okCode(parsed.resultCode)) throw new Error(`API 결과코드 ${parsed.resultCode} (${parsed.resultMsg || "메시지 없음"})`);
        if (scheme === "http") console.warn("※ http로 연결됐어요(https 인증서 문제로 보임).");
        return parsed;
      } catch (e) {
        lastErr = e;
        console.warn(`요청 실패(${scheme}, 시도 ${attempt}/${TRIES}): ${e.message}${causeOf(e)}`);
        // 서버가 응답을 준 경우(HTTP·게이트웨이·결과코드 오류)는 재시도해도 같으니 바로 던져요.
        if (/^HTTP |^API 결과코드|^API 오류/.test(e.message)) throw e;
      }
    }
    if (attempt < TRIES) await new Promise((res) => setTimeout(res, attempt * 4000)); // 4초→8초 백오프
  }
  throw lastErr;
}

async function main() {
  const KEY = (process.env.MOFA_API_KEY || "").trim();
  if (!KEY) {
    console.log("인증키(Secrets)가 없어 건너뛰어요. GitHub Secrets에 MOFA_API_KEY(공공데이터포털 '일반 인증키 Decoding')를 넣어 주세요.");
    process.exit(0);
  }
  // data.go.kr 키는 보통 Decoding 값을 넣고 URL 인코딩해서 보내요. 이미 인코딩된(%가 든) 값이면 그대로 써요(이중 인코딩 방지).
  const svcKey = /%[0-9A-Fa-f]{2}/.test(KEY) ? KEY : encodeURIComponent(KEY);

  // 1) 국가·지역별 현재 여행경보
  let alarm;
  try { alarm = await callApi(svcKey, "TravelAlarmService2/getTravelAlarmList2"); }
  catch (e) { console.error("경보 목록 조회 실패:", e.message + causeOf(e)); process.exit(1); }
  if (!alarm.items.length) { console.error("경보 목록이 비어 있어요(키 승인 대기/파라미터 문제일 수 있어요)."); process.exit(1); }

  // 처음 확인용: 첫 항목 키/값 로그 (필드명이 예상과 다르면 여기서 보고 pick() 후보에 추가)
  console.log("샘플 항목 키:", Object.keys(alarm.items[0]).join(", "));
  console.log("샘플 항목:", JSON.stringify(alarm.items[0]).slice(0, 300));

  const { countries, matched, latest } = normalizeAlarms(alarm.items);
  if (!matched) { console.error("필드 매칭 실패: ISO/경보단계를 못 읽었어요. 위 '샘플 항목 키'로 pick() 후보를 맞춰 주세요."); process.exit(1); }

  // 2) 여행경보 변경 이력 — 별도 서비스(CountryWarningHistoryService, 데이터셋 15059195).
  //    TravelAlarmService2 아래에는 조정 오퍼레이션이 없어요(NO_OPENAPI_SERVICE).
  //    정확한 오퍼레이션명이 공개 문서로 확인이 안 돼서 후보를 차례로 시도하고 결과를 알려줘요.
  //    키가 이 데이터셋에 활용신청(승인)돼 있어야 접근돼요(아니면 SERVICE_ACCESS_DENIED).
  const HISTORY_OPS = [
    "CountryWarningHistoryService/getCountryHistoryList", // data.go.kr 15059195 공식 경로(XML)
    "CountryWarningHistoryService/getCountryWarningHistoryList",
  ];
  let adjustments = [];
  let historyOp = "";
  for (const op of HISTORY_OPS) {
    try {
      const adj = await callApi(svcKey, op);
      historyOp = op;
      console.log(`✔ 변경 이력 서비스 확인: ${op} (${adj.items.length}건)`);
      if (adj.items[0]) console.log("  이력 샘플 키:", Object.keys(adj.items[0]).join(", "));
      adjustments = adj.items.slice(0, 40).map((it) => ({
        date: pick(it, "written_dt", "writtendt", "wrtDt", "regDt", "adjust_dt", "chng_dt", "aplcn_dt").slice(0, 10),
        country: pick(it, "country_nm", "countrynm", "ctryNm"),
        iso: pick(it, "country_iso_alp2", "countryisoalp2").toUpperCase(),
        title: pick(it, "title", "subject", "remark", "cn", "region_ty"),
        after: pick(it, "after_alarm_lvl", "afteralarmlvl", "aft_alarm_lvl", "alarm_lvl"),
        before: pick(it, "before_alarm_lvl", "beforealarmlvl", "bfr_alarm_lvl"),
      })).filter((x) => x.date || x.country);
      adjustments.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
      break;
    } catch (e) {
      const m = e.message || "";
      if (/NO_OPENAPI_SERVICE|없거나 폐기/.test(m)) { console.warn(`  (경로 아님) ${op}`); continue; }
      if (/ACCESS_DENIED|LIMITED|결과코드 (20|22|30)|권한|등록되지|접근/.test(m)) {
        console.warn(`  (활용신청 필요) ${op} → 이 키는 '국가별 여행경보 히스토리(데이터셋 15059195)'에 아직 승인되지 않았어요. [${m.slice(0, 160)}]`);
        break; // 서비스는 있는데 권한이 없음 → 더 시도 안 함
      }
      console.warn(`  (오류) ${op}: ${m.slice(0, 200)}`);
    }
  }
  if (!historyOp) console.log("변경 이력은 생략해요(경로 미확인/미승인). 현재 경보 단계는 정상 수집됐어요.");

  // 히스토리가 있으면 국가별 '기준일(최근 변경일)'을 채워요 → 사이트가 off.updated 로 실제 날짜를 보여줘요.
  let latestAdj = "";
  for (const a of adjustments) {
    if (a.date && a.date > latestAdj) latestAdj = a.date;
    if (a.iso && a.date && countries[a.iso] && a.date > (countries[a.iso].updated || "")) countries[a.iso].updated = a.date;
  }

  const next = {
    source: "대한민국 외교부(공공데이터포털) 국가·지역별 여행경보",
    sourceUrl: "https://www.0404.go.kr/",
    updated: latest || latestAdj || kstDay(),
    countsBy: { countries: Object.keys(countries).length, rows: matched, adjustments: adjustments.length },
    countries, adjustments,
  };

  let old = null;
  try { old = JSON.parse(fs.readFileSync(OUT, "utf8")); } catch { /* 처음 */ }
  const same = old && JSON.stringify({ ...old, fetchedAt: 0 }) === JSON.stringify({ ...next, fetchedAt: 0 });
  if (same) { console.log(`변경 없음 (${next.updated}, ${next.countsBy.countries}개국)`); process.exit(0); }
  fs.writeFileSync(OUT, JSON.stringify({ ...next, fetchedAt: new Date().toISOString() }, null, 1) + "\n");
  console.log(`저장: ${next.countsBy.countries}개국 · 행 ${matched} · 조정 ${adjustments.length} · 최신 ${next.updated}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
