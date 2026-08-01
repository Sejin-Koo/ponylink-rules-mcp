export default function Home() {
  return (
    <main style={{ fontFamily: "sans-serif", padding: "2rem" }}>
      <h1>ponylink-rules-mcp</h1>
      <p>포니링크/링크아이 사규(취업규칙, 인사규정, 징계규정 등) 검색 전용 MCP 서버입니다.</p>
      <p>이 서버는 읽기 전용이며, ponylink_rules 컬렉션만 다룹니다. 다른 지식베이스(M&amp;A/영문계약/가치평가)는 노출하지 않습니다.</p>
      <p>
        MCP 엔드포인트: <code>/api/mcp</code>
      </p>
    </main>
  );
}
