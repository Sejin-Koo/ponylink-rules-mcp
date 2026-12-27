import { createMcpHandler } from "mcp-handler";
import { z } from "zod";

const QDRANT_URL = process.env.QDRANT_URL;
const QDRANT_API_KEY = process.env.QDRANT_API_KEY;
const VOYAGE_API_KEY = process.env.VOYAGE_API_KEY;

// 이 서버는 아래 컬렉션 하나만 다룹니다. 클라이언트가 컬렉션명을 지정할 수 없도록
// 코드에 고정해서, 이 서버를 통해서는 다른 지식베이스(M&A/계약/가치평가 등)가
// 절대 노출되지 않게 합니다.
const COLLECTION = "ponylink_rules";

const EMBED_MODEL = "voyage-3.5";
const OUTPUT_DIMENSION = 1024;
const RERANK_MODEL = "rerank-2.5";
const RETRIEVE_MULTIPLIER = 4;

/** Voyage AI로 쿼리 텍스트를 임베딩 벡터로 변환 */
async function embedQuery(text) {
  const res = await fetch("https://api.voyageai.com/v1/embeddings", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${VOYAGE_API_KEY}`,
    },
    body: JSON.stringify({
      input: [text],
      model: EMBED_MODEL,
      input_type: "query",
      output_dimension: OUTPUT_DIMENSION,
    }),
  });
  if (!res.ok) {
    throw new Error(`Voyage embed 실패 (${res.status}): ${await res.text()}`);
  }
  const data = await res.json();
  return data.data[0].embedding;
}

/** Voyage AI rerank로 검색 결과 재정렬 */
async function rerankDocuments(query, documents, topK) {
  const res = await fetch("https://api.voyageai.com/v1/rerank", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${VOYAGE_API_KEY}`,
    },
    body: JSON.stringify({
      query,
      documents,
      model: RERANK_MODEL,
      top_k: topK,
    }),
  });
  if (!res.ok) {
    throw new Error(`Voyage rerank 실패 (${res.status}): ${await res.text()}`);
  }
  const data = await res.json();
  return data.data; // [{ index, relevance_score }, ...]
}

/** ponylink_rules 컬렉션에서만 벡터 검색 (신버전 Query API 사용) */
async function qdrantQuery(vector, limit) {
  const res = await fetch(
    `${QDRANT_URL}/collections/${encodeURIComponent(COLLECTION)}/points/query`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "api-key": QDRANT_API_KEY,
      },
      body: JSON.stringify({
        query: vector,
        limit,
        with_payload: true,
      }),
    }
  );
  if (!res.ok) {
    throw new Error(`Qdrant 검색 실패 (${res.status}): ${await res.text()}`);
  }
  const data = await res.json();
  return data.result.points; // [{ id, score, payload }, ...]
}

/** ponylink_rules 컬렉션 자체의 정보만 조회 (다른 컬렉션 목록은 절대 노출하지 않음) */
async function getCollectionInfo() {
  const res = await fetch(
    `${QDRANT_URL}/collections/${encodeURIComponent(COLLECTION)}`,
    { headers: { "api-key": QDRANT_API_KEY } }
  );
  if (!res.ok) {
    throw new Error(`컬렉션 정보 조회 실패 (${res.status}): ${await res.text()}`);
  }
  const data = await res.json();
  return data.result?.points_count ?? "알 수 없음";
}

const handler = createMcpHandler(
  (server) => {
    server.registerTool(
      "ponylink_rules_info",
      {
        title: "포니링크 사규 지식베이스 정보",
        description:
          "포니링크/링크아이 사규(취업규칙, 인사규정, 징계규정, 복무규정, 급여규정 등) " +
          "지식베이스에 저장된 총 청크 수를 반환합니다. 이 서버는 사규 검색 전용이며, " +
          "다른 지식베이스(M&A/계약/가치평가 등)는 다루지 않습니다.",
        inputSchema: {},
      },
      async () => {
        const count = await getCollectionInfo();
        return {
          content: [
            {
              type: "text",
              text: `포니링크/링크아이 사규 지식베이스: 총 ${count}개 청크 저장됨.`,
            },
          ],
        };
      }
    );

    server.registerTool(
      "search_ponylink_rules",
      {
        title: "포니링크 사규 검색",
        description:
          "포니링크/링크아이의 사규(취업규칙, 인사규정, 징계규정, 복무규정, 급여규정, " +
          "여비규정, 정관 등)에서 의미 기반 검색을 수행합니다. 자연어 질문을 " +
          "그대로 입력하면 관련도 높은 순으로 규정명, 조항, 발췌문을 반환합니다. " +
          "발췌문은 기본 400자에서 잘리고, 잘리면 '발췌 400자 / 전체 N자'로 표시됩니다 — max_chars=0으로 다시 부르면 조문 전문을 줍니다. " +
          "이 도구는 읽기 전용이며 사규 컬렉션만 검색합니다.",
        inputSchema: {
          query: z.string().describe("자연어 검색어 또는 질문 (예: '연차휴가 며칠 쓸 수 있어?')"),
          top_k: z
            .number()
            .int()
            .min(1)
            .max(20)
            .default(5)
            .describe("반환할 결과 개수 (기본 5)"),
          max_chars: z.coerce
            .number()
            .int()
            .min(0)
            .max(20000)
            .default(400)
            .describe("결과마다 보여 줄 글자 수 (기본 400). 0이면 자르지 않고 조문 전문을 줄바꿈까지 그대로 준다"),
        },
      },
      async ({ query, top_k, max_chars }) => {
        const limit = max_chars ?? 400;
        const topK = top_k ?? 5;
        const queryVector = await embedQuery(query);
        const retrieved = await qdrantQuery(queryVector, topK * RETRIEVE_MULTIPLIER);

        if (retrieved.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: `사규 지식베이스에서 검색 결과가 없습니다.`,
              },
            ],
          };
        }

        const documents = retrieved.map((r) => r.payload?.text || "");
        const reranked = await rerankDocuments(query, documents, topK);

        const resultBlocks = reranked.map((r, rank) => {
          const original = retrieved[r.index];
          const payload = original.payload || {};
          // 전에는 짧은 조문에도 늘 "..."을 붙여, 잘렸는지 전문인지 구분할 수 없었다(2026-12-28 발견)
          const full = String(payload.text || "");
          const cut = limit > 0 && full.length > limit;
          const snippet = cut ? `${full.slice(0, limit).replace(/\n/g, " ")}...\n(발췌 ${limit}자 / 전체 ${full.length}자 — 전문은 max_chars=0으로 다시 호출)` : full;
          const docTitle = payload.doc_title || payload.book_title || "(제목없음)";
          const article = payload.article_no
            ? `${payload.chapter === "부칙" && payload.article_no !== "부칙" ? "부칙 " : ""}${payload.article_no}${payload.article_title ? " " + payload.article_title : ""}`
            : "";
          const source = article ? `${docTitle} ${article}` : docTitle;
          return (
            `${rank + 1}위 (관련도: ${r.relevance_score.toFixed(3)})\n` +
            `출처: ${source}\n` +
            `내용: ${snippet}`
          );
        });

        return {
          content: [
            {
              type: "text",
              text: `검색어: "${query}" (사규 지식베이스)\n\n${resultBlocks.join("\n\n")}`,
            },
          ],
        };
      }
    );
  },
  {},
  { basePath: "/api", maxDuration: 60, verboseLogs: true }
);

// ─── 접근 게이트 ─────────────────────────────────────────────────────────────
// 이 서버는 포니링크/링크아이 사규를 그대로 검색해 주므로, 엔드포인트 주소만 알면
// 누구나 호출할 수 있는 상태를 막는다. 호출자는 URL 쿼리스트링으로 발급받은
// 게이트키를 전달한다:  https://<도메인>/api/mcp?k=<발급키>
//
//   MCP_GATE_KEYS : 허용 키 목록(쉼표 구분). **비어 있으면 게이트 비활성**(모두 통과).
//   MCP_GATE_MODE : "enforce"면 키가 없거나 목록에 없을 때 401 차단.
//                   그 밖(기본 "observe")이면 통과시키되 로그만 남긴다.
//
// 로그에는 키 전문 대신 발급 대상 식별자(plk_<대상>_… 의 <대상>)만 남긴다.
const GATE_KEYS = (process.env.MCP_GATE_KEYS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const GATE_MODE = (process.env.MCP_GATE_MODE || "observe").trim().toLowerCase();

function keyLabel(k) {
  if (!k) return "(none)";
  const m = String(k).match(/^plk_([A-Za-z0-9]+)_/);
  return m ? m[1] : `${String(k).slice(0, 8)}…`;
}

function withGate(h) {
  return async (req, ctx) => {
    let k = null;
    try {
      k = new URL(req.url).searchParams.get("k");
    } catch (e) {
      k = null;
    }
    const allowed = GATE_KEYS.length === 0 || (!!k && GATE_KEYS.includes(k));
    console.log(
      `[gate] mode=${GATE_MODE} method=${req.method} caller=${keyLabel(k)} allowed=${allowed}`
    );
    if (!allowed && GATE_MODE === "enforce") {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32001,
            message:
              "접근 권한이 없습니다. 이 서버는 발급받은 게이트키가 포함된 주소(…/api/mcp?k=<발급키>)로만 호출할 수 있습니다.",
          },
        }),
        { status: 401, headers: { "Content-Type": "application/json" } }
      );
    }
    return h(req, ctx);
  };
}

export const GET = withGate(handler);
export const POST = withGate(handler);
export const DELETE = withGate(handler);
