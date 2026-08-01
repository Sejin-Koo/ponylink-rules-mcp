export const metadata = {
  title: "ponylink-rules-mcp",
  description: "포니링크/링크아이 사규 검색 전용 MCP 서버 (읽기 전용)",
};

export default function RootLayout({ children }) {
  return (
    <html lang="ko">
      <body>{children}</body>
    </html>
  );
}
