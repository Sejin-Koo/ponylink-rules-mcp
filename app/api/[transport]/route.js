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
          "여비규정, 정관 등 총 36종)에서 의미 기반 검색을 수행합니다. 자연어 질문을 " +
          "그대로 입력하면 관련도 높은 순으로 규정명, 조항, 발췌문을 반환합니다. " +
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
        },
      },
      async ({ query, top_k }) => {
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
          const snippet = (payload.text || "").slice(0, 400).replace(/\n/g, " ");
          const docTitle = payload.doc_title || payload.book_title || "(제목없음)";
          const article = payload.article_no
            ? `${payload.article_no}${payload.article_title ? " " + payload.article_title : ""}`
            : "";
          const source = article ? `${docTitle} ${article}` : docTitle;
          return (
            `${rank + 1}위 (관련도: ${r.relevance_score.toFixed(3)})\n` +
            `출처: ${source}\n` +
            `내용: ${snippet}...`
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

export { handler as GET, handler as POST, handler as DELETE };
