# 💎 Holdr

**[繁體中文](README.md) | [English](README.en.md)**

為 diamond hands 而設，簡單、self-hosted 的**個人投資組合**追蹤工具 —
記錄買賣，以 live 市價查看持倉、當日盈虧、總盈虧及資產配置，
全部集於一個深色、適合手機使用的 dashboard。

以 [T3 stack](https://create.t3.gg/) 建成：Next.js + tRPC + Prisma +
Tailwind。不需 API key，不需付費服務。登入後可保存交易紀錄，訪客亦可瀏覽。

## 功能

- **持倉** — 代號、數量、平均成本（已計入費用）
- **交易** — 完整買賣紀錄；持倉由紀錄重新計算，
  所以倉位永遠不會與紀錄不符（刪除一筆交易，
  持倉會自動修正）
- **Dashboard** — 投資組合總值、當日盈虧、總盈虧、成本、
  附 live 價格的持倉表、資產配置條
- **Live 價格** — 由 server 端擷取並 cache 60s，client
  永不直接連接報價供應商
- 預設**深色主題**

## 資料來源

報價由 server 端擷取，in-memory cache 為 60 秒：

1. **Finnhub**（`finnhub.io/api/v1/quote`）— 免費方案提供 real-time 美股報價
   （60 calls/min）。設定了 `FINNHUB_API_KEY` 時優先使用（在 finnhub.io
   免費註冊，再加為 Worker secret / `.env` 變數）。
2. **Yahoo Finance** chart API（`query1.finance.yahoo.com/v8/finance/chart`）
   — 不需 key，延遲約 ~15min。數條日線即可得出最新價格
   *以及*前收市價，當日盈虧一欄由此計算。
3. **Stooq** CSV（`stooq.com/q/l/?s=…&f=sd2t2ohlcv&h&e=csv`）— 後備，
   只有收市價。

如果全部失敗，該持倉會顯示 `—`，並且不計入總值。
報價並非財務建議。

## 開始使用

```bash
npm install

# 1. 複製 env，並指向一個資料庫（預設為 sqlite）
cp .env.example .env

# 2. 建立資料庫
npm run db:push

# 3. 執行
npm run dev
```

開啟 http://localhost:3000 — 記錄第一筆買入，dashboard 便會活起來。

## 環境變數

| 變數 | 必需 | 備註 |
| --- | --- | --- |
| `DATABASE_URL` | 是 | 本機開發用 `file:./db.sqlite`；hosted 環境可用任何 Prisma 支援的 URL |
| `NEXTAUTH_SECRET` | 只限 prod | `openssl rand -base64 32` |
| `NEXTAUTH_URL` | 否 | 網站本身 URL，用於登入連結 |
| `DISCORD_CLIENT_ID` / `DISCORD_CLIENT_SECRET` | 否 | 另一個登入 provider，與 email 連結並存 |

交易紀錄（transactions、holdings、每日 snapshot、backup）屬於**已登入用戶**：
每一行都有 user id，其他人不能讀取或修改。訪客只見空白 dashboard，
仍可在自己的瀏覽器連接券商。此規則由 `src/server/ledger-owner.test.ts` 看守。

## Scripts

```bash
npm run dev          # dev server
npm run build        # production build
npm run start        # 執行 production build
npm run db:push      # 將 schema push 到資料庫（dev）
npm run db:migrate   # 套用 migration（prod）
npm run db:studio    # Prisma Studio 資料瀏覽器
npm run lint         # eslint
```

## 項目結構

```
prisma/
  schema.prisma        # Holding、Transaction，+ NextAuth model
src/
  app/
    page.tsx           # dashboard 入口（server component，預先擷取資料）
    _components/
      dashboard.tsx    # dashboard UI（client component）
  server/
    api/routers/
      portfolio.ts     # tRPC：summary、quote、transactions、record/delete
    market.ts          # server 端報價擷取（Yahoo + Stooq，有 cache）
    db.ts              # Prisma client
    auth.ts            # NextAuth（交易紀錄需要登入）
  trpc/                # tRPC client/server helper
```

## 在 Cloudflare Workers 上線

此 repo 已可經 [@opennextjs/cloudflare](https://opennext.js.org/cloudflare)
deploy 到 Cloudflare Workers（與 `ownerledgr` 的設定相同 —
不使用已 deprecated 的 `next-on-pages`）。

Workers 上沒有本機 sqlite 檔案，所以有 `DB` binding 時，app 會使用
**D1 資料庫**（`src/server/db.ts` 會經 `@prisma/adapter-d1` 自動切換；
在本機則繼續使用 `DATABASE_URL`）。

一次性 dashboard 設定：

1. **建立 D1 資料庫**：Cloudflare dashboard → Workers & Pages →
   D1 SQL → Create → 命名為 `stonk-go-db`。
2. **將 repo 指向它**：將 database ID 貼入 `wrangler.jsonc`
   （`d1_databases[0].database_id`，取代 `REPLACE_WITH_D1_DATABASE_ID`）。
3. **連接 git integration**：Workers & Pages → Create → 連接
   `hectorchanht/holdr`，build command 為 `npm run build:worker`，deploy
   command 為 `npx wrangler deploy`。
4. **套用 schema**：首次 deploy 之後，執行
   `npx wrangler d1 execute stonk-go-db --remote --file=prisma/migrations/20261005233129_portfolio/migration.sql`
   （日後如有更多 migration 檔案，逐個重複執行）。

本機 worker 預覽：`npm run preview`（以 opennext build，再經
workerd 提供）。

## Interactive Brokers（可選）

Dashboard 有一張 **Interactive Brokers** 卡，經 IBKR 的 **Flex Web Service**
擷取你的真實倉位及交易分析（read-only）— 這是以 token 驗證的報告 API，
所以任何地方都不需要執行 IB Gateway 或 TWS。

**任何 IB 用戶都可以連接 — 不需登入。** 如果 server 沒有設定 IBKR
帳戶，卡片會顯示連接表格：貼上你的 Flex token +
query ID 一次，瀏覽器便會記住（localStorage）。當 cache 資料過時，
app 會在頁面載入時自動 sync（「self update」）。你的
token 只在 sync 時傳送給 IBKR，絕不儲存在 server。
如果 server *已經*設定帳戶（見下面的 env 變數），則只有
`IBKR_FLEX_USER_EMAIL` 所指用戶可將其 sync 至自己帳戶。

在 Client Portal 的一次性設定（每位用戶）：

1. **Performance & Reports → Flex Queries** — 建立一個 *Activity* Flex
   Query，包含 **Open Positions**、**Trades** 及 **Cash Transactions**
   三個部分。記下它的 Query ID。
2. **Settings → Account Settings → Reporting → Flex Web Service** —
   產生 token（有效期最長約 ~1 年；請設定提醒以便更換）。
3. 二選一：
   - 將兩者貼入 app 的連接表格（由瀏覽器保存，每位用戶各自設定），或
   - 將 `IBKR_FLEX_TOKEN`、`IBKR_FLEX_QUERY_ID` 及 `IBKR_FLEX_USER_EMAIL`
     （帳戶持有人的登入 email）設為 Worker secret / `.env` 變數。

Sync 會擷取倉位、交易執行紀錄及現金流動；分析
畫面顯示已實現盈虧（IBKR FIFO）、股息、已付佣金、按代號
細分的數字及近期交易。

備註：

- Flex 資料是**每日收市後**的資料（收市後更新），並非 live。
- Token 只有 read-only 報告權限，但請當作密碼看待。
- Sync 所得的倉位是 snapshot；成本仍以你的手動交易紀錄
  為 source of truth。
- 如果甚麼都沒有設定，卡片會改為顯示以上設定步驟。

## 備註及 roadmap

- 預設使用 SQLite；如要 hosted deploy，將 `DATABASE_URL` 改為
  Postgres/MySQL，再執行 `npm run db:migrate`。
- 報價在 server 端 cache 60s，dashboard 每
  2 分鐘自動更新一次。
- 可能的下一步：多幣種支援、股息／拆股、CSV 匯入、
  投資組合歷史圖表、watchlist。

## 連結

https://holdr.lol

## 聯絡

- hello@holdr.lol
- support@holdr.lol

## 授權

此軟件以 PolyForm Noncommercial License 1.0.0 授權 - 見 [LICENSE](LICENSE)。

將此軟件用於商業或業務用途，須事先取得 Dawn Studio 的書面確認。
