# 台指期即時看盤儀表板（TXF Dashboard）

線上網址：https://txf.pymininggold.xyz

台指期近月合約的即時看盤網站：N 分 K 線與壓力支撐、技術評級、籌碼、早盤與夜盤漲跌判斷、恐慌指數（VIXTWN），以及「我的部位」續抱回測。資料全部來自期交所與證交所公開資料，由後端自行抓取、計算。

> 本網站內容為統計與技術指標的整理，不構成任何投資建議。

## 功能

| 區塊 | 說明 | 主要程式 |
|---|---|---|
| 摘要（首頁） | 壓力支撐、開盤前預測、夜盤每小時判斷、恐慌指數、最近的評級轉換，一頁看完 | `public/index.html` |
| 開盤跳空訊號 | 早盤 08:45 開盤價比夜盤 05:00 收盤低 0.2% 以上 → 開盤做空、收盤平倉。3 年回測 138 次、勝率約 53%、平均每筆 +62 點（扣 4 點成本），開盤前先算出觸發價，盤中顯示即時損益，自動記錄實盤結果 | `lib/gapsignal.mjs` |
| 進場：跳空日・反彈失敗做空 | 跳空日（開盤比夜盤收盤低 0.2% 以上）等價格連續 6 根 5 分 K 收在 VWAP 之上後，收盤跌回 VWAP 之下做空，停損在反彈高點，收盤前出清。出場採「大賺小賠」：浮盈達到停損距離後移保本；極高波動（近 20 日平均振幅 ≥2%）時停損上限為進場價 +0.3%。依近 20 日振幅顯示波動環境（低波動不建議做）。5 年回測（2022–2026）140 筆、勝率 44%、平均賺 +165／平均賠 −52 點、平均每筆 +44 點、最大回落 739 點；依本金與風險 % 算建議口數 | `lib/gapvwap.mjs` |
| 接下來一小時預計波動 | 預測頁：每盤開盤滿 60 分鐘後每小時預測接下來 60 分鐘最高到最低的點數，附八成區間（對數線性迴歸＋最近 200 次自動校正；2023～2026 往前滾動驗證區間命中 79%）。不預測漲跌（方向猜對約 51%） | `lib/hourrange.mjs` |
| 今日放空參考區 | 只在高波動（近 20 日平均振幅 ≥2%）啟用：前一日日盤收盤 +1% 碰到就放空，停損 +0.3%，收盤前出清。5 年回測高波動日 67 筆、勝率 37%、平均賺 +391／平均賠 −113 點、平均每筆 +75 點；優勢集中在 2026 年 | `lib/shortzone.mjs` |
| 進場前檢查 | 依使用者自己的成交紀錄整理：現價在近 60 分鐘區間的位置、前 15 分鐘逆勢或順勢、時段，做多／做空各給綠黃紅燈與總評（只當下單前對照，不是買賣訊號） | `lib/checklist.mjs` |
| 訊號通知、風險計算機 | 跳空日開盤、反彈滿 6 根、做空訊號、移保本、出場時跳瀏覽器通知加提示音；依停損點數算微台口數、單日虧損上限燈號（只存在瀏覽器） | `public/index.html` |
| 美股時事 | 美國經濟數據行事曆（ForexFactory）、大型科技／半導體股財報日期（Nasdaq）、川普 Truth Social 最新貼文（trumpstruth.org 存檔，自動翻成中文，附英文原文）、手動維護的重大事件（`data/events.json`，例如黃仁勳國會作證） | `lib/news.mjs` |
| K 線與壓力支撐 | 即時 N 分 K（預設 10 分，線上設定為 5 分）；壓力支撐由密集成交帶、放量轉折、影線拒絕、Pivot 四種來源聚類而成 | `lib/market.mjs`、`lib/levels.mjs` |
| 行情判斷（日線） | 依 20／60 日均線判斷多方／空方／盤整，附前一日盤 Floor Pivot 參考價位 | `lib/regime.mjs` |
| 技術評級 | 均線組與震盪指標投票，得出強力買入～強力賣出與看漲 % | `lib/rating.mjs` |
| 籌碼（收盤後） | 三大法人期貨未平倉、外資選擇權、P/C Ratio、散戶多空比、現貨三大法人買賣超 | `lib/chips.mjs` |
| 早盤判斷 | 邏輯斯迴歸預測下一個日盤漲跌，含 walk-forward 回測命中率與判斷紀錄 | `lib/forecast.mjs`、`lib/predict-live.mjs`、`lib/history.mjs` |
| 夜盤 | 夜盤進行中每整點估計收盤高於／低於日盤收盤的機率，收盤後對答案 | `lib/nightcast.mjs` |
| 我的部位 | 輸入方向、成本、口數，以歷史相似行情回測續抱 1／3／5 個交易日的損益 | `lib/position.mjs` |
| 恐慌指數 | 臺指選擇權波動率指數 VIXTWN，日收盤與盤中即時 | `lib/vix.mjs` |

## 資料來源

- 期交所 MIS 即時行情：`mis.taifex.com.tw/futures/api/getChartData1M`、`getChartDataTick`（1 分 K、VIX 即時）
- 期交所逐筆成交每日下載：`taifex.com.tw/file/taifex/Dailydownload/DailydownloadCSV/`
- 期交所期貨每日交易行情：`taifex.com.tw/cht/3/futDataDown`（歷史日資料，最多回補 37 個月）
- 期交所三大法人、選擇權、VIX 檔案：`taifex.com.tw/cht/3/`、`/cht/7/`
- 證交所三大法人買賣金額：`twse.com.tw/rwd/zh/fund/BFI82U`

## 目錄結構

```
server.mjs          後端主程式：輪詢行情、組合狀態、提供 HTTP / SSE
lib/                各功能的抓取與計算模組（見上表）
public/index.html   前端頁面（HTML + CSS + JS 單一檔案）
data/               執行時自動累積的資料快取
  daily/            每日逐筆成交（依合約、分鐘彙整）
  hist/             每月歷史日資料
  vix/              VIX 日收盤
  live-YYYYMM.json  當月合約即時分鐘資料
  chips.json、forecasts.json、nightcasts.json  籌碼與判斷紀錄
  gap-signal.json   開盤跳空訊號紀錄（回測補入＋實盤）
  gap-vwap.json     跳空日・反彈失敗做空的交易紀錄（回測補入＋實盤）
  news.json         美股時事快取（含川普貼文中文翻譯）
  short-zone.json   今日放空參考區的交易紀錄（回測補入＋實盤）
  events.json       手動維護的重大事件（日期、標題、說明、是否重要）
deploy/txf.service  正式主機的 systemd 服務設定
```

## 本機執行

需要 Node.js 20 以上，沒有其他套件相依。

```bash
node server.mjs
# 開啟 http://localhost:8730
```

啟動時會先回補最近幾天的逐筆成交資料，需要等一下才會出現畫面。

環境變數：

| 變數 | 預設值 | 說明 |
|---|---|---|
| `PORT` | `8730` | HTTP 埠號 |
| `BAR_MIN` | `10` | K 棒分鐘數（線上為 `5`） |
| `POLL_MS` | `5000` | 盤中輪詢 MIS 的間隔（毫秒）；非交易時段改為每分鐘 |
| `TZ` | — | 建議設為 `Asia/Taipei` |

## API

| 路徑 | 說明 |
|---|---|
| `GET /` | 前端頁面 |
| `GET /api/state` | 目前完整狀態（JSON） |
| `GET /api/news` | 美股時事：經濟數據、財報、川普貼文 |
| `GET /api/stream` | Server-Sent Events，狀態有變化時推送 |
| `GET /api/position?dir=1&cost=34300&lots=1&loss=20000` | 部位回測。`dir`：1 做多／-1 放空；`cost`：成本價；`lots`：口數；`loss`：最大可承受虧損（元，選填） |

## 部署

正式環境是 Google Compute Engine 上的 Ubuntu 主機（VM 名稱 `txf`，us-west1-a）：

- 程式位置：`/home/txf/txf`，以 `txf` 使用者執行
- 服務：systemd `txf.service`（見 `deploy/txf.service`），當機會自動重啟，log 寫在 `server.log`
- 對外：Caddy 自動處理 HTTPS，反向代理到 `localhost:8730`

更新流程：

```bash
# 1. 把改過的檔案傳到主機
gcloud compute scp --zone us-west1-a server.mjs txf:/tmp/
# 2. 在主機上放到程式目錄並重啟
gcloud compute ssh txf --zone us-west1-a --command \
  'sudo cp /tmp/server.mjs /home/txf/txf/ && sudo chown txf:txf /home/txf/txf/server.mjs && sudo systemctl restart txf'
# 3. 看 log 確認正常
gcloud compute ssh txf --zone us-west1-a --command 'sudo tail -n 30 /home/txf/txf/server.log'
```

只改 `public/index.html` 時不需要重啟，伺服器每次請求都會重新讀取這個檔案。
